import {
  connectsToHeldKey,
  E2eeCryptoError,
  openPreviousKey,
  openSealedGroupKey,
  openSelfWrap,
  wrapForSelf,
  type GroupKey,
  type IdentityKey,
  type PreviousKeyLink,
} from "../../domain/crypto"
import type { GroupChainLink } from "../../domain/groupKeyCopy"

/** グループの鍵の鎖の、開け方と受け取り方（#300。design.md の D1）。通信も保存もしない */

/** サーバーが返す鎖の 1 段（本人の分） */
export interface ServerChainLink extends GroupChainLink {
  sealed: string | null
}

/** 使い終わった生の鍵を消す */
export function wipe(keys: readonly GroupKey[]): void {
  for (const { raw } of keys) raw.fill(0)
}

/** 開けなければ null（鍵か包みが違う）。ほかの失敗はそのまま投げる */
async function tryOpen(open: () => Promise<GroupKey>): Promise<GroupKey | null> {
  try {
    return await open()
  } catch (error) {
    if (error instanceof E2eeCryptoError) return null
    throw error
  }
}

const newestFirst = <T extends { version: number }>(links: readonly T[]): T[] =>
  [...links].sort((a, b) => b.version - a.version)

/**
 * 本人の包みと鎖で開ける鍵を、新しい版から順にすべて開く。公開鍵で包まれたもの（sealed）は使わない。
 * 呼んだ側が、使い終わったら wipe で消す
 */
export async function openChain(
  dataKey: CryptoKey,
  userId: string,
  groupId: string,
  chain: readonly GroupChainLink[]
): Promise<GroupKey[]> {
  const opened: GroupKey[] = []
  let above: { key: GroupKey; previousWrapped: string | null } | null = null
  for (const { keyId, version, selfWrapped, previousWrapped } of newestFirst(chain)) {
    let key: GroupKey | null = null
    if (selfWrapped) key = await tryOpen(() => openSelfWrap(dataKey, userId, { groupId, keyId, version }, selfWrapped))
    if (!key && above?.previousWrapped && above.key.version === version + 1) {
      const { key: next, previousWrapped: wrapped } = above
      key = await tryOpen(() => openPreviousKey(next, { keyId, wrapped }))
    }
    if (key) opened.push(key)
    above = key && { key, previousWrapped }
  }
  return opened
}

/** その版から古いほうへの鎖（connectsToHeldKey に渡す形）。途中の版がなければ、そこまで */
function linksBelow(chain: readonly GroupChainLink[], version: number): PreviousKeyLink[] {
  const links: PreviousKeyLink[] = []
  for (let current = version; current > 1; current--) {
    const wrapped = chain.find((link) => link.version === current)?.previousWrapped
    const previous = chain.find((link) => link.version === current - 1)
    if (!wrapped || !previous) break
    links.push({ keyId: previous.keyId, wrapped })
  }
  return links
}

/**
 * サーバーの鎖を、手元の写しに足す。手元の段は消さない。
 * 本人の包みが両方にあって違うとき（作り直しで DK が替わったなど）は、今の DK で開けるほうを残す
 */
async function mergeChain(
  dataKey: CryptoKey,
  userId: string,
  groupId: string,
  local: readonly GroupChainLink[],
  server: readonly ServerChainLink[]
): Promise<GroupChainLink[]> {
  const idOf = ({ keyId, version }: GroupChainLink) => `${version}:${keyId}`
  const merged = new Map(local.map((link) => [idOf(link), link]))
  for (const { keyId, version, previousWrapped, selfWrapped } of server) {
    const link = { keyId, version, previousWrapped, selfWrapped }
    const kept = merged.get(idOf(link))
    if (kept) {
      // 同じ鍵の鎖は変わらない。サーバーが違うものを返しても、手元の古い版を開けなくしない
      link.previousWrapped = kept.previousWrapped ?? previousWrapped
      if (kept.selfWrapped && kept.selfWrapped !== selfWrapped) {
        const [works] = selfWrapped ? await openChain(dataKey, userId, groupId, [{ ...link, previousWrapped: null }]) : []
        if (works) wipe([works])
        else link.selfWrapped = kept.selfWrapped
      }
    }
    merged.set(idOf(link), link)
  }
  return newestFirst([...merged.values()])
}

export interface ReceiveOptions {
  dataKey: CryptoKey
  userId: string
  groupId: string
  local: readonly GroupChainLink[]
  server: readonly ServerChainLink[]
  /**
   * 手がかりのない版 1 を受け取ってよいか（この端末がそのグループを平文として同期したことがあり、
   * 鍵をまだ 1 つも持ったことがない。design.md の「偽の鍵を受け取らない」の 4）
   */
  trustsFirstKey: boolean
  /** 自分の公開鍵の組（sealed を開くときだけ呼ぶ）。なければ null */
  identity: () => Promise<Pick<IdentityKey, "publicKey" | "privateKey"> | null>
}

/**
 * サーバーの鎖を受け取り、確かめられた鍵だけを本人の包みにして足す。
 * 公開鍵で包まれて届いた鍵は、だれでも作れるので、解けただけでは受け取らない。すでに持つ鍵に鎖で行き着くか、
 * 最初の版 1 のときだけ受け取る。held は、最後に開けた鍵の全部（呼んだ側が wipe で消す）
 */
export async function receiveChain(options: ReceiveOptions): Promise<{ chain: GroupChainLink[]; held: GroupKey[] }> {
  const { dataKey, userId, groupId, local, server, trustsFirstKey } = options
  let chain = await mergeChain(dataKey, userId, groupId, local, server)
  let held = await openChain(dataKey, userId, groupId, chain)
  for (const { keyId, version, sealed } of newestFirst(server).reverse()) {
    const newest = held.at(0)
    if (!sealed || (newest && version <= newest.version)) continue
    const identity = await options.identity()
    if (!identity) break
    const candidate = await tryOpen(() => openSealedGroupKey(identity, userId, { groupId, keyId, version }, sealed))
    if (!candidate) continue
    try {
      const isTrusted = newest
        ? await connectsToHeldKey(candidate, linksBelow(chain, version), newest)
        : version === 1 && trustsFirstKey
      if (!isTrusted) continue
      const selfWrapped = await wrapForSelf(dataKey, userId, candidate)
      chain = chain.map((link) => (link.keyId === keyId && link.version === version ? { ...link, selfWrapped } : link))
    } finally {
      wipe([candidate])
    }
    wipe(held)
    held = await openChain(dataKey, userId, groupId, chain)
  }
  return { chain, held }
}
