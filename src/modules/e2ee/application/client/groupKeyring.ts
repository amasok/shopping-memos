import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import type { GroupEncryptionState, SyncGroupState } from "@/shared/schemas/sync"
import {
  deriveGroupAccessValue,
  E2eeCryptoError,
  importGroupValueKey,
  openIdentityKey,
  type GroupKey,
  type GroupValueKey,
  type IdentityKey,
  type ValueKey,
} from "../../domain/crypto"
import {
  NO_GROUP_KEYS,
  type GroupKeyCopies,
  type GroupKeyCopy,
  type GroupKeyStore,
  type JoinRequestCopy,
  type RekeyRequestCopy,
} from "../../domain/groupKeyCopy"
import { JOIN_REQUEST_TTL_MS } from "../../domain/groupInvite"
import type { DeviceKeys } from "./deviceKeys"
import { openChain, receiveChain, wipe, type ServerChainLink } from "./groupChain"

/**
 * 端末の、グループの鍵束（#300 の段階 2。design.md の D1）
 *
 * - 端末の DB には包みの写しだけを置く（groupKeyStore.ts）。個人のデータの鍵（DK）が開いている間だけ、写しから値の鍵を解いて、
 *   取り出せない CryptoKey としてメモリに持つ。DK が閉じる・替わると、渡した view もすぐに鍵を返さなくなる
 * - サーバーから届いた鍵は、確かめられたものだけを受け取る（groupChain.ts）。受け取れなければ「鍵待ち」にする
 * - 暗号化したグループだと一度知ったら、サーバーが平文だと言っても戻さない
 */

export interface MyWraps {
  identity: { generation: number; publicKey: string; wrappedPrivateKey: string } | null
  /** 消えたグループの分も入る */
  groups: { groupId: string; chain: ServerChainLink[] }[]
}

export interface GroupKeyApi {
  getState(input: { groupId: string }): Promise<{
    state: GroupEncryptionState
    currentKeyId: string | null
    rotationNeeded: boolean
    chain: ServerChainLink[]
  }>
  listMyWraps(): Promise<MyWraps>
  saveSelfWrap(input: {
    groupId: string
    keyId: string
    accessValue: string
    generation: number
    selfWrapped: string
  }): Promise<unknown>
  /** 自分に届いている、有効な招待（参加の申し込みの記録があるときだけ呼ぶ） */
  listReceivedInvites(): Promise<readonly { id: string }[]>
}

/** グループの値を書こうとしたが、今の鍵を持っていない（message は利用者に出せる文） */
export class GroupKeyWaitingError extends Error {
  constructor() {
    super("このグループの鍵がまだ届いていないので、変更できません")
    this.name = "GroupKeyWaitingError"
  }
}

/** 端末の行とキューの読み書きで使う面。DB のトランザクションの中でも呼べるように、すべて待たずに返す */
export interface GroupKeyView {
  /** DK が開いていて、写しを解き終えている */
  isReady(): boolean
  /** 平文のグループか（暗号化したと、まだ知らない） */
  isPlain(groupId: string): boolean
  /** 切り替えが終わったと知っている（平文の値は受け取らない） */
  isEncrypted(groupId: string): boolean
  isMember(groupId: string): boolean
  /** 状態を一度でも確かめたグループか（抜けた・消えたグループも含む） */
  isKnown(groupId: string): boolean
  /** もうないグループ。抜けたと確かめたものは除く（isStale の間は、どちらかまだ分からない） */
  isGone(groupId: string): boolean
  /** 本人の包みを読み直す必要が残っている（消えたグループの鍵が、まだ届いていないかもしれない） */
  isStale(): boolean
  /** メンバーが抜けて、鍵の入れ替えを待っている */
  isRotating(groupId: string): boolean
  /** 今の鍵の ID（鍵を持っていなくても分かる） */
  currentKeyId(groupId: string): string | null
  /** 書くときに使う今の鍵。鍵待ち・閉じているときは null */
  currentKey(groupId: string): GroupValueKey | null
  /** そのグループの行の値を解く鍵 */
  keyOf(groupId: string, keyId: string): GroupValueKey | null
  /** もうないグループの鍵（個人の行に残った `e1.g` を解く） */
  goneKey(keyId: string): GroupValueKey | null
}

/** 鍵待ちか（自分の鍵は開いているのに、メンバーのグループの今の鍵を持っていない） */
export const isWaitingForKey = (view: GroupKeyView, groupId: string): boolean =>
  view.isReady() && view.isMember(groupId) && !view.isPlain(groupId) && view.currentKey(groupId) === null

/** 今もメンバーのグループの、知っている状態 */
export type MemberGroup = Pick<GroupKeyCopy, "groupId" | "state" | "plainSynced" | "rotationNeeded">

interface HeldKey {
  version: number
  value: GroupValueKey
}

interface Loaded {
  copies: GroupKeyCopies
  dataKey: CryptoKey | null
  /** グループの ID → 鍵の ID → 値の鍵 */
  held: ReadonlyMap<string, ReadonlyMap<string, HeldKey>>
}

const STATE_ORDER: Record<GroupEncryptionState, number> = { plain: 0, switching: 1, encrypted: 2 }

const laterState = (a: GroupEncryptionState, b: GroupEncryptionState) => (STATE_ORDER[a] >= STATE_ORDER[b] ? a : b)

const newCopy = (groupId: string): GroupKeyCopy => ({
  groupId,
  isMember: true,
  state: "plain",
  plainSynced: false,
  knownVersion: 0,
  currentKeyId: null,
  rotationNeeded: false,
  chain: [],
  hasUnsavedWrap: false,
})

/** サーバーの状態を足す。平文には戻さず、今の鍵の ID も、ないと言われただけでは消さない */
function withServerState(
  copy: GroupKeyCopy,
  server: Pick<SyncGroupState, "state" | "currentKeyId" | "rotationNeeded">
): GroupKeyCopy {
  return {
    ...copy,
    isMember: true,
    hasLeft: undefined,
    state: laterState(copy.state, server.state),
    currentKeyId: server.currentKeyId ?? copy.currentKeyId,
    rotationNeeded: server.rotationNeeded,
  }
}

/** この端末から出した申し込みが承認されて入った、まだ鍵のないグループかもしれないか */
const mayBeJoined = (copy: GroupKeyCopy, request: JoinRequestCopy) =>
  copy.isMember && copy.state !== "plain" && copy.chain.length === 0 && !request.memberOf.includes(copy.groupId)

/** その申し込みで、このグループの最初の鍵を受け取ってよいか（招待がまだ届いているなら、承認されていない） */
const joinRequestFor = (copy: GroupKeyCopy, copies: GroupKeyCopies) =>
  copies.joinRequests?.find((request) => request.isSettled && mayBeJoined(copy, request))

const NO_REQUESTS: ReadonlyMap<string, number> = new Map()

const isSame = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

const codeOf = (error: unknown) => (error instanceof Error ? error.message : null)

function replaceCopy(copies: GroupKeyCopies, next: GroupKeyCopy): GroupKeyCopies {
  const others = copies.groups.filter(({ groupId }) => groupId !== next.groupId)
  return { ...copies, groups: [...others, next] }
}

const withoutRekey = (copies: GroupKeyCopies, groupId: string): GroupKeyCopies => ({
  ...copies,
  rekeyRequests: copies.rekeyRequests?.filter((request) => request.groupId !== groupId),
})

export function createGroupKeyring(params: {
  userId: string
  api: GroupKeyApi
  keys: Pick<DeviceKeys, "currentKey">
  store: GroupKeyStore
  now?: () => number
}) {
  const { userId, api, keys, store, now: clock = Date.now } = params
  let loaded: Loaded = { copies: NO_GROUP_KEYS, dataKey: null, held: new Map() }
  const listeners = new Set<() => void>()
  /** 自分が承認できる申し込みの件数（最後の同期の応答。0 件のグループは入れない） */
  let requestCounts = NO_REQUESTS

  const openKey = (): ValueKey | null => keys.currentKey(userId)
  const copyOf = (groupId: string) => loaded.copies.groups.find((copy) => copy.groupId === groupId)
  const isReady = () => loaded.dataKey !== null && openKey()?.key === loaded.dataKey

  const keyOf = (groupId: string, keyId: string): GroupValueKey | null =>
    isReady() ? (loaded.held.get(groupId)?.get(keyId)?.value ?? null) : null

  function currentKey(groupId: string): GroupValueKey | null {
    const copy = copyOf(groupId)
    if (!copy?.isMember || copy.state === "plain" || copy.currentKeyId === null || !isReady()) return null
    const key = loaded.held.get(groupId)?.get(copy.currentKeyId)
    // 知っている一番新しい版より古い鍵が「今の鍵」だと言われても、使わない
    return key && key.version >= copy.knownVersion ? key.value : null
  }

  const createView = (): GroupKeyView => ({
    isReady,
    isPlain: (groupId) => (copyOf(groupId)?.state ?? "plain") === "plain",
    isEncrypted: (groupId) => copyOf(groupId)?.state === "encrypted",
    isMember: (groupId) => copyOf(groupId)?.isMember ?? false,
    isKnown: (groupId) => copyOf(groupId) !== undefined,
    isGone(groupId) {
      const copy = copyOf(groupId)
      return copy !== undefined && !copy.isMember && !copy.hasLeft
    },
    isStale: () => loaded.copies.isStale,
    isRotating: (groupId) => copyOf(groupId)?.rotationNeeded ?? false,
    currentKeyId: (groupId) => copyOf(groupId)?.currentKeyId ?? null,
    currentKey,
    keyOf,
    goneKey(keyId) {
      const gone = loaded.copies.groups.find(
        ({ groupId, isMember }) => !isMember && loaded.held.get(groupId)?.has(keyId)
      )
      return gone ? keyOf(gone.groupId, keyId) : null
    },
  })

  /** 替わるたびに別のオブジェクトにする（画面が、読み直すかを見分けるため） */
  let view = createView()

  /** 画面の読み書きに関わる分（平文のグループは入れない） */
  const signatureOf = ({ copies, held }: Loaded) =>
    JSON.stringify(
      copies.groups
        .filter(({ state, isMember }) => state !== "plain" || !isMember)
        .map(({ groupId, isMember, state, currentKeyId, knownVersion }) => [
          groupId,
          isMember,
          state,
          currentKeyId,
          knownVersion,
          [...(held.get(groupId)?.keys() ?? [])],
        ])
    )

  function setLoaded(next: Loaded): void {
    // 読む側は、解き終えるまで「鍵が閉じている」として待つので、DK が替わったら必ず知らせる
    const isChanged = loaded.dataKey !== next.dataKey || signatureOf(loaded) !== signatureOf(next)
    loaded = next
    if (!isChanged) return
    view = createView()
    for (const listener of listeners) listener()
  }

  /** 写しから値の鍵を解く。同じ DK で前に解いた鍵は、同じ CryptoKey のまま使う（解いた値のメモが鍵ごとなので） */
  async function openCopies(copies: GroupKeyCopies, dataKey: CryptoKey): Promise<Loaded["held"]> {
    const before = loaded.dataKey === dataKey ? loaded : null
    const held = new Map<string, ReadonlyMap<string, HeldKey>>()
    for (const { groupId, chain } of copies.groups) {
      if (chain.length === 0) continue
      const kept = before?.held.get(groupId)
      const previous = before?.copies.groups.find((copy) => copy.groupId === groupId)
      if (kept && isSame(previous?.chain, chain)) {
        held.set(groupId, kept)
        continue
      }
      const opened = await openChain(dataKey, userId, groupId, chain)
      try {
        const values = await Promise.all(
          opened.map(async (key) => ({
            version: key.version,
            value: kept?.get(key.keyId)?.value ?? (await importGroupValueKey(key)),
          }))
        )
        if (values.length > 0) held.set(groupId, new Map(values.map((key) => [key.value.keyId, key])))
      } finally {
        wipe(opened)
      }
    }
    return held
  }

  let loads = 0
  let latest: Promise<void> = Promise.resolve()

  async function readCopies(mine: number): Promise<void> {
    const dataKey = openKey()?.key ?? null
    const copies = await store.read()
    if (dataKey === loaded.dataKey && isSame(copies, loaded.copies)) return
    const held = dataKey ? await openCopies(copies, dataKey) : new Map<string, never>()
    // 解いている間に始まった読み込みのほうが新しい
    if (mine === loads) setLoaded({ copies, dataKey, held })
  }

  /** 端末の写しを読み、開いている DK で解く。DK が閉じていれば、メモリの鍵を捨てる */
  async function load(): Promise<void> {
    const mine = ++loads
    latest = readCopies(mine)
    await latest
    if (mine !== loads) await latest
  }

  /** 渡し直しの申し込みの期限の内か（期限の切れた申し込みは、サーバーでも承認できない） */
  const isRekeyActive = (request: RekeyRequestCopy): boolean => clock() - request.requestedAt < JOIN_REQUEST_TTL_MS

  async function update(change: (current: GroupKeyCopies) => GroupKeyCopies): Promise<void> {
    await store.update(change)
    await load()
  }

  /** 自分の公開鍵の組を開く。登録がない・今の世代のものでない・自分の DK で開けないなら null */
  function identityReader(key: ValueKey): (wraps?: MyWraps) => Promise<IdentityKey | null> {
    let opened: Promise<IdentityKey | null> | null = null
    return (wraps) =>
      (opened ??= (async () => {
        const { identity } = wraps ?? (await api.listMyWraps())
        return identity ? openIdentity(key, userId, identity) : null
      })())
  }

  /** サーバーの鎖を受け取って写しに足す。ほかのタブが先に変えていたら、読み直してやり直す */
  async function receive(
    key: ValueKey,
    groupId: string,
    chain: readonly ServerChainLink[],
    identity: () => Promise<IdentityKey | null>,
    base: (copy: GroupKeyCopy) => GroupKeyCopy
  ): Promise<void> {
    for (;;) {
      const copiesBefore = await store.read()
      const before = copiesBefore.groups.find((copy) => copy.groupId === groupId)
      const copy = base(before ?? newCopy(groupId))
      const joinRequest = joinRequestFor(copy, copiesBefore)
      const rekeyRequest = copiesBefore.rekeyRequests?.find((request) => request.groupId === groupId && isRekeyActive(request))
      let usedRequest: string | null = null
      let isRekeyed = false
      const received = await receiveChain({
        dataKey: key.key,
        userId,
        groupId,
        local: copy.chain,
        server: chain,
        trustsFirstKey({ version, sealed, publicKey }) {
          if (version === 1 && copy.plainSynced && copy.knownVersion === 0) return true
          // 抜けた後に入り直したときも、知っている版より古い鍵は受け取らない
          if (version < copy.knownVersion) return false
          if (rekeyRequest?.publicKey === publicKey && !rekeyRequest.seenSealed.includes(sealed)) {
            isRekeyed = true
            return true
          }
          if (!joinRequest) return false
          usedRequest = joinRequest.inviteId
          return true
        },
        identity,
      })
      const knownVersion = Math.max(copy.knownVersion, received.held.at(0)?.version ?? 0)
      const current = received.held.find((held) => held.keyId === copy.currentKeyId)
      const hasSavedWrap = chain.some((link) => link.keyId === copy.currentKeyId && link.selfWrapped !== null)
      const hasUnsavedWrap = copy.isMember && current !== undefined && !hasSavedWrap
      wipe(received.held)
      // 受け取っている間に鍵が閉じたか、作り直しで替わった
      if (openKey()?.key !== key.key) return
      const next: GroupKeyCopy = { ...copy, chain: received.chain, knownVersion, hasUnsavedWrap }
      let isOvertaken = false
      await store.update((copies) => {
        const now = copies.groups.find((other) => other.groupId === groupId)
        const left = copies.joinRequests?.filter(({ inviteId }) => inviteId !== usedRequest)
        // 申し込みの手がかりは 1 回だけ使う。ほかのグループの鍵を受け取るのに、先に使われていたらやり直す
        const isRequestGone = usedRequest !== null && left?.length === copies.joinRequests?.length
        const isRekeyGone = isRekeyed && !copies.rekeyRequests?.some((request) => isSame(request, rekeyRequest))
        isOvertaken = !isSame(now, before) || isRequestGone || isRekeyGone
        if (isOvertaken) return copies
        // 今の鍵が届いたら（QR など、ほかの道でも）、渡し直しの手がかりを残さない
        const isDone = (isRekeyed || current !== undefined) && copies.rekeyRequests?.some((request) => request.groupId === groupId)
        if (isSame(now, next) && !isDone) return copies
        const rest: GroupKeyCopies = usedRequest === null ? copies : { ...copies, joinRequests: left }
        return replaceCopy(isDone ? withoutRekey(rest, groupId) : rest, next)
      })
      if (!isOvertaken) return
    }
  }

  /** 受け取った鍵を、自分の DK で包んだものをサーバーに置く。置けなくても、端末の写しで読み書きできる */
  async function saveWrap(key: ValueKey, groupId: string): Promise<void> {
    const copy = (await store.read()).groups.find((other) => other.groupId === groupId)
    if (!copy?.hasUnsavedWrap) return
    const held = await openChain(key.key, userId, groupId, copy.chain)
    const link = copy.chain.find(({ keyId }) => keyId === copy.currentKeyId)
    const current = held.find(({ keyId }) => keyId === copy.currentKeyId)
    try {
      if (!link?.selfWrapped || !current) return
      await api.saveSelfWrap({
        groupId,
        keyId: current.keyId,
        accessValue: await deriveGroupAccessValue(current),
        generation: key.version,
        selfWrapped: link.selfWrapped,
      })
    } catch (error) {
      // 鍵が入れ替わった・公開鍵の登録がまだなどで断られた。印を残し、次の同期で状態を取り直してから送る
      if (codeOf(error)?.startsWith("E2EE_")) return
      throw error
    } finally {
      wipe(held)
    }
    await store.update((copies) => {
      const now = copies.groups.find((other) => other.groupId === groupId)
      if (!now?.hasUnsavedWrap || now.currentKeyId !== copy.currentKeyId) return copies
      return replaceCopy(copies, { ...now, hasUnsavedWrap: false })
    })
  }

  /** 1 つのグループの状態と鍵を取り直す。取り直せたら onConfirmed を呼ぶ（抜けていたときは呼ばない） */
  async function refreshGroup(
    groupId: string,
    identity: () => Promise<IdentityKey | null>,
    onConfirmed: (groupId: string) => void
  ): Promise<void> {
    let server: Awaited<ReturnType<GroupKeyApi["getState"]>>
    try {
      server = await api.getState({ groupId })
    } catch (error) {
      if (codeOf(error) !== E2EE_ERRORS.groupNotMember) throw error
      // 抜けたか、消えた。知っているグループは、次の pull の所属グループの一覧で片づける。知らないグループは一覧の差に
      // 出ないので、ここで覚えて、どちらなのかを本人の包みで確かめる
      await store.update((copies) => {
        if (copies.groups.some((copy) => copy.groupId === groupId)) return copies
        return { ...copies, groups: [...copies.groups, { ...newCopy(groupId), isMember: false }], isStale: true }
      })
      return
    }
    const key = openKey()
    if (!key) {
      await store.update((copies) => {
        const now = copies.groups.find((copy) => copy.groupId === groupId) ?? newCopy(groupId)
        const next = withServerState(now, server)
        return isSame(now, next) ? copies : replaceCopy(copies, next)
      })
      onConfirmed(groupId)
      return
    }
    await receive(key, groupId, server.chain, identity, (copy) => withServerState(copy, server))
    onConfirmed(groupId)
    await saveWrap(key, groupId)
  }

  /** 本人の包みを読み直し、消えたグループの鍵を受け取り、抜けたグループの包みの写しを消す */
  async function refreshWraps(key: ValueKey, identity: (wraps: MyWraps) => Promise<IdentityKey | null>): Promise<void> {
    const wraps = await api.listMyWraps()
    const memberIds = new Set((await store.read()).groups.filter((copy) => copy.isMember).map((copy) => copy.groupId))
    const gone = wraps.groups.filter(({ groupId }) => !memberIds.has(groupId))
    for (const { groupId, chain } of gone) {
      await receive(key, groupId, chain, () => identity(wraps), (copy) => ({
        ...copy,
        isMember: false,
        hasLeft: undefined,
        state: "encrypted",
      }))
    }
    if (openKey()?.key !== key.key) return
    const received = new Set(gone.map(({ groupId }) => groupId))
    const listed = new Set(wraps.groups.map(({ groupId }) => groupId))
    await store.update((copies) => ({
      ...copies,
      // 読んでいる間に、ほかのタブが消えたグループに気づいた。その鍵はまだ受け取っていないので、もう一度読む
      isStale: copies.groups.some(
        ({ groupId, isMember }) => !isMember && listed.has(groupId) && !received.has(groupId)
      ),
      // サーバーは、抜けた人の包みを消し、消えたグループの包みは残す
      groups: copies.groups.map((copy) =>
        copy.isMember || listed.has(copy.groupId)
          ? copy
          : { ...copy, hasLeft: true, plainSynced: false, chain: [], hasUnsavedWrap: false }
      ),
    }))
  }

  /** 申し込んだ招待が、もう届いていないかを確かめる（承認されると、招待は消える） */
  async function settleJoinRequests(): Promise<void> {
    const listed = new Set((await api.listReceivedInvites()).map(({ id }) => id))
    await store.update((copies) => {
      const joinRequests = copies.joinRequests?.map((request) =>
        listed.has(request.inviteId) ? request : { ...request, isSettled: true }
      )
      return isSame(copies.joinRequests, joinRequests) ? copies : { ...copies, joinRequests }
    })
  }

  const needsRefresh = (copy: GroupKeyCopy) =>
    copy.isMember && copy.state !== "plain" && (copy.hasUnsavedWrap || currentKey(copy.groupId) === null)

  return {
    load,

    /** 今の面。鍵や状態が替わると、別のオブジェクトになる */
    getView: (): GroupKeyView => view,

    /** 今もメンバーのグループと、知っている状態 */
    memberGroups: (): MemberGroup[] =>
      loaded.copies.groups
        .filter(({ isMember }) => isMember)
        .map(({ groupId, state, plainSynced, rotationNeeded }) => ({ groupId, state, plainSynced, rotationNeeded })),

    /** 自分の公開鍵の組を開く。登録がない・今の世代のものでない・鍵が閉じているなら null */
    async openOwnIdentity(): Promise<IdentityKey | null> {
      const key = openKey()
      return key && identityReader(key)()
    },

    /**
     * 参加を申し込む前に呼ぶ。承認で届く鍵を、この端末で 1 回だけ受け取れるようにする。送れたか分からない申し込みを
     * 送り直すときは、前の記録のまま使う（その間に承認されて入ったグループを、前からのグループと数えないため）
     */
    noteJoinRequest: (inviteId: string): Promise<void> =>
      update((copies) => {
        const known = copies.joinRequests ?? []
        if (known.some((request) => request.inviteId === inviteId && !request.isSettled)) return copies
        const others = known.filter((request) => request.inviteId !== inviteId)
        const memberOf = copies.groups.filter(({ isMember }) => isMember).map(({ groupId }) => groupId)
        return { ...copies, joinRequests: [...others, { inviteId, memberOf, isSettled: false }] }
      }),

    /**
     * この端末から申し込んだ記録があるか。ほかの端末から申し込んだ・ログアウトで写しを消した・期限の切れた招待が
     * 招待し直されて、記録がなければ、承認されてもこの端末では鍵を受け取れない（もう一度申し込めば受け取れる）
     */
    hasJoinRequest: async (inviteId: string): Promise<boolean> =>
      (await store.read()).joinRequests?.some((request) => request.inviteId === inviteId && !request.isSettled) ?? false,

    /**
     * 鍵の渡し直しを申し込む前に呼ぶ。承認で届く鍵を、この端末で 1 回だけ受け取れるようにする。
     * 送り直すときは、前に覚えた「申し込む前から届いていた鍵」のまま使う（その間に承認されて届いた鍵を受け取れるように）。
     * 期限の切れた記録は使わず、覚え直す
     */
    async noteRekeyRequest(groupId: string, publicKey: string): Promise<void> {
      const { chain } = await api.getState({ groupId })
      const seenSealed = chain.flatMap(({ sealed }) => (sealed ? [sealed] : []))
      await update((copies) => {
        const known = copies.rekeyRequests?.find((request) => request.groupId === groupId)
        if (known?.publicKey === publicKey && isRekeyActive(known)) return copies
        const others = copies.rekeyRequests?.filter((request) => request.groupId !== groupId) ?? []
        const request = { groupId, publicKey, seenSealed, requestedAt: clock(), isSent: false }
        return { ...copies, rekeyRequests: [...others, request] }
      })
    },

    /** 渡し直しの申し込みを、サーバーが受け付けたか断ったかを覚える。断られても、前に受け付けられた申し込みは残す */
    settleRekeyRequest: (groupId: string, isAccepted: boolean): Promise<void> =>
      update((copies) => {
        const request = copies.rekeyRequests?.find((other) => other.groupId === groupId)
        if (!request || (!isAccepted && request.isSent)) return copies
        const { rekeyRequests: others = [], ...rest } = withoutRekey(copies, groupId)
        return { ...rest, rekeyRequests: isAccepted ? [...others, { ...request, requestedAt: clock(), isSent: true }] : others }
      }),

    /**
     * この端末から、今の公開鍵で渡し直しを申し込んだ日時。受け付けられていない・期限が切れた・もう鍵が届いた・
     * 申し込んだ後に公開鍵が替わった（承認されても受け取れない）なら null
     */
    async rekeyRequestedAt(groupId: string, publicKey: string): Promise<number | null> {
      const request = (await store.read()).rekeyRequests?.find((other) => other.groupId === groupId)
      if (!request?.isSent || request.publicKey !== publicKey || !isRekeyActive(request)) return null
      return request.requestedAt
    },

    /** 自分が承認できる申し込みの件数（グループごと。替わると別のオブジェクトになる） */
    getRequestCounts: (): ReadonlyMap<string, number> => requestCounts,

    /**
     * 今のグループの鍵（生）を開いて work に渡し、終わったら 0 で埋める（鍵の入れ替え・切り替え・招待だけで使う。
     * work の外に持ち出さない）。今の鍵を持っていない・閉じているなら、work を呼ばずに null
     */
    async withCurrentKey<T>(groupId: string, work: (key: GroupKey, own: ValueKey) => Promise<T>): Promise<T | null> {
      const own = openKey()
      const keyId = currentKey(groupId)?.keyId
      const chain = copyOf(groupId)?.chain
      if (!own || !keyId || !chain) return null
      const version = loaded.held.get(groupId)?.get(keyId)?.version
      const opened = await openChain(own.key, userId, groupId, chain)
      try {
        const key = opened.find((other) => other.keyId === keyId && other.version === version)
        return key ? await work(key, own) : null
      } finally {
        wipe(opened)
      }
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    /** sync.pull の応答の、所属グループと状態を覚える（行を入れる前に呼ぶ。鍵が閉じていてもよい） */
    async observe(groupIds: readonly string[], states: readonly SyncGroupState[] | undefined): Promise<void> {
      const stateOf = new Map((states ?? []).map((state) => [state.id, state]))
      const members = new Set(groupIds)
      await update((copies) => {
        let isStale = copies.isStale
        const known = new Map(copies.groups.map((copy) => [copy.groupId, copy]))
        for (const groupId of members) {
          const copy = known.get(groupId) ?? newCopy(groupId)
          const server = stateOf.get(groupId)
          if (!server) {
            // 状態を返さない前の版のサーバー。知らないグループを平文とは決めない
            if (known.has(groupId)) known.set(groupId, { ...copy, isMember: true, hasLeft: undefined })
            continue
          }
          const next = withServerState(copy, server)
          known.set(groupId, { ...next, plainSynced: copy.plainSynced || next.state === "plain" })
        }
        for (const copy of copies.groups) {
          if (members.has(copy.groupId) || !copy.isMember) continue
          // 平文と知っていたグループも、知らない間に切り替わってから消えたのかもしれないので、本人の包みを読む
          isStale = true
          known.set(copy.groupId, { ...copy, isMember: false, rotationNeeded: false, hasUnsavedWrap: false })
        }
        const next: GroupKeyCopies = { ...copies, groups: [...known.values()], isStale }
        // 招待がなくなった後の所属の一覧にも、入ったグループがない。断られたか取り消されたので、手がかりを残さない
        const joinRequests = copies.joinRequests?.filter(
          (request) => !request.isSettled || next.groups.some((copy) => mayBeJoined(copy, request))
        )
        if (joinRequests) next.joinRequests = joinRequests
        // サーバーは、抜けた人の申し込みを消す。戻されたときは申し込み直してもらう
        const rekeyRequests = copies.rekeyRequests?.filter(({ groupId }) => members.has(groupId))
        if (rekeyRequests) next.rekeyRequests = rekeyRequests
        return isSame(copies, next) ? copies : next
      })
      const counts = new Map((states ?? []).flatMap((state) => state.approvableRequests > 0 ? [[state.id, state.approvableRequests]] : []))
      if (isSame([...counts], [...requestCounts])) return
      requestCounts = counts
      for (const listener of listeners) listener()
    },

    /** 個人の行に届いた `e1.g` の鍵の ID を伝える。知らない鍵があれば、次の refresh で本人の包みを読み直す */
    async noteKeys(keyIds: readonly string[]): Promise<void> {
      const known = new Set(loaded.copies.groups.flatMap(({ chain }) => chain.map(({ keyId }) => keyId)))
      if (keyIds.every((keyId) => known.has(keyId))) return
      await update((copies) => (copies.isStale ? copies : { ...copies, isStale: true }))
    },

    /**
     * 手元の鍵と合わないグループと、groupIds のグループの、状態と鍵を取り直す。鍵が閉じていれば groupIds の状態だけ。
     * 1 つのグループの失敗でほかを止めない。取り直せたグループは onConfirmed で伝え、最後に、最初の失敗を投げる
     */
    async refresh(groupIds: readonly string[] = [], onConfirmed: (groupId: string) => void = () => {}): Promise<void> {
      const key = openKey()
      const wanted = new Set(groupIds)
      if (key) for (const copy of loaded.copies.groups) if (needsRefresh(copy)) wanted.add(copy.groupId)
      const shouldReadWraps = key !== null && loaded.copies.isStale
      const hasJoinRequests = key !== null && (loaded.copies.joinRequests?.length ?? 0) > 0
      if (wanted.size === 0 && !shouldReadWraps && !hasJoinRequests) return
      const failures: unknown[] = []
      const attempt = (work: Promise<void>) => work.catch((error) => void failures.push(error))
      if (hasJoinRequests) await attempt(settleJoinRequests())
      const readIdentity = key ? identityReader(key) : async () => null
      if (key && shouldReadWraps) await attempt(refreshWraps(key, readIdentity))
      for (const groupId of wanted) await attempt(refreshGroup(groupId, () => readIdentity(), onConfirmed))
      await load()
      if (failures.length > 0) throw failures[0]
    },
  }
}

export type GroupKeyring = ReturnType<typeof createGroupKeyring>

/** 登録してある公開鍵の組を開く。今の世代のものでないか、自分の DK で開けなければ null */
export async function openIdentity(
  key: ValueKey,
  userId: string,
  identity: NonNullable<MyWraps["identity"]>
): Promise<IdentityKey | null> {
  if (identity.generation !== key.version) return null
  try {
    return await openIdentityKey(key.key, userId, key.version, identity)
  } catch (error) {
    if (error instanceof E2eeCryptoError) return null
    throw error
  }
}
