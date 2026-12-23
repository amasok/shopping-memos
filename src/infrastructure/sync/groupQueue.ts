import type { ShoppingMemosDB, SyncQueueItem } from "@/lib/db"
import { sealChecked } from "@/modules/e2ee/application/client/groupHandover"
import type { GroupKeyView } from "@/modules/e2ee/application/client/groupKeyring"
import { decryptValue, type GroupValueKey, type ValueKey } from "@/modules/e2ee/domain/crypto"
import { E2EE_COLUMNS, type E2eeCell } from "@/modules/e2ee/domain/encryptedColumns"
import { E2EE_WRITE_REJECTIONS, parseE1Envelope } from "@/shared/schemas/e2ee"
import { needsCompoundBackfill } from "./backfillCompoundPatch"
import { E2EE_TABLE_OF, hasOutdatedValues, hasPlainValues, scopeOfOperation, type OperationScope } from "./personalValues"

/**
 * グループの鍵が合わないときの、キューの操作の扱い（#300。design-migration.md の「断られた変更を失わない」）
 *
 * - 今の鍵で送れない操作は、待たせるか、patch の値を元の鍵で解いて今のスコープの今の鍵で包み直す。端末の行からは取らない
 * - 鍵が合わずに断られた操作は waitingForKey にする。ここで包み直すまで送らない
 * - 待たせるのは同じスコープ（個人か、そのグループ）の、後の操作まで。ほかのスコープの操作は送る
 */

export interface QueueKeys {
  groups: GroupKeyView | null
  /** 個人の値を書く鍵。閉じている・まだ暗号化を始めていないなら null */
  personal: ValueKey | null
  /** 断られてから、状態をまだ取り直せていないグループ。断られた操作は、待たせたままにする（同じ値を送り続けない） */
  unconfirmed: ReadonlySet<string>
}

/** 個人の値の鍵の状態（SyncEngine の SyncCipher） */
type PersonalCipher = { key: ValueKey | null; generation: number; sealing: boolean }

/** 送る・包み直してから送る・待たせる・もう送れない */
type Verdict = "send" | "reseal" | "wait" | "lost"

const UNSENT = new Set<SyncQueueItem["status"]>(["pending", "waitingForKey"])

const envelopesOf = (op: SyncQueueItem) =>
  E2EE_COLUMNS[E2EE_TABLE_OF[op.entity]].flatMap((column) => {
    const value = op.patch?.[column]
    const envelope = typeof value === "string" ? parseE1Envelope(value) : null
    return envelope ? [envelope] : []
  })

const groupKeyIdsOf = (op: SyncQueueItem) =>
  envelopesOf(op).flatMap((envelope) => (envelope.scope === "group" ? [envelope.keyId] : []))

/** もうないグループの操作。行は個人のものになったので、個人の鍵で包み直す */
function verdictOfGone(op: SyncQueueItem, { groups, personal }: QueueKeys): Verdict {
  // 抜けたのか、グループが消えたのかは、本人の包みを読み直すまで分からない。同期の途中で鍵が閉じたときも待つ
  if (groups!.isStale() || !personal || !groups!.isReady()) return "wait"
  return groupKeyIdsOf(op).every((keyId) => groups!.goneKey(keyId)) ? "reseal" : "lost"
}

function verdictOf(op: SyncQueueItem, scope: OperationScope, keys: QueueKeys): Verdict {
  const { groups, unconfirmed } = keys
  if (!groups) return "send"
  const isWaiting = op.status === "waitingForKey"
  const keyIds = groupKeyIdsOf(op)
  const hasPlain = hasPlainValues(op)
  // 送ったが答えの届かなかった操作は、サーバーで処理済みかもしれないので、同じ ID のまま送り直す（平文は送らない）
  const isResend = !isWaiting && op.attempted === true && !hasPlain
  if (scope.isPersonal) return isResend || (!isWaiting && keyIds.length === 0) ? "send" : verdictOfGone(op, keys)

  const { groupId } = scope
  if (!groupId) return isWaiting ? "lost" : "send"
  // 積んだときとは別のグループの行にされていたら、中身を移さない
  const isMoved = op.groupId !== undefined && op.groupId !== groupId
  if (!groups.isMember(groupId)) {
    if (isResend) return "send"
    // 状態をまだ確かめていない（前の版のアプリが積んだ後の、最初の同期など）。送る前に確かめる
    if (!groups.isKnown(groupId)) return "wait"
    // 平文のグループから抜けた・消えたなら、今までどおり送って、サーバーに断らせる。ただし、知らない間に
    // 切り替わってから消えたのかもしれないので、個人の鍵が開いていれば、本人の包みで確かめるまで平文を送らない
    if (groups.isPlain(groupId) && !isWaiting) return keys.personal && groups.isStale() ? "wait" : "send"
    return groups.isGone(groupId) ? verdictOfGone(op, keys) : "lost"
  }
  if (isWaiting && unconfirmed.has(groupId)) return "wait"
  if (groups.isPlain(groupId)) return isWaiting || keyIds.length > 0 ? "wait" : "send"
  if (isResend) return "send"
  if (groups.isRotating(groupId)) return "wait"
  const key = groups.currentKey(groupId)
  if (needsCompoundBackfill(op) && !key) return "wait"
  const currentKeyId = groups.currentKeyId(groupId)
  const isCurrent =
    !hasPlain && envelopesOf(op).every((envelope) => envelope.scope === "group" && envelope.keyId === currentKeyId)
  if (isCurrent) return isWaiting ? "reseal" : "send"
  if (!key) return "wait"
  const canOpen = envelopesOf(op).every(
    (envelope) => envelope.scope === "group" && groups.keyOf(groupId, envelope.keyId) !== null
  )
  return canOpen && !isMoved ? "reseal" : "lost"
}

/** 待たせる単位。同じスコープの操作の順は入れ替えない */
const laneOf = (scope: OperationScope) => (scope.isPersonal ? "personal" : `group:${scope.groupId ?? ""}`)

/**
 * 送れる操作を、積んだ順に limit 件まで選ぶ。先に書き換えが要る操作があれば null（sealQueue と resealQueue からやり直す）。
 * 呼び出し元のトランザクションの中で呼ぶ
 */
export async function pickOperations(
  db: ShoppingMemosDB,
  limit: number,
  cipher: PersonalCipher | null,
  keys: QueueKeys
): Promise<SyncQueueItem[] | null> {
  const picked: SyncQueueItem[] = []
  const blocked = new Set<string>()
  let after = -Infinity
  for (;;) {
    const chunk = await db.syncQueue
      .where("seq")
      .above(after)
      .filter((op) => UNSENT.has(op.status))
      .limit(limit)
      .toArray()
    for (const op of chunk) {
      after = op.seq
      const scope = await scopeOfOperation(db, op)
      const lane = laneOf(scope)
      if (blocked.has(lane)) continue
      const verdict = verdictOf(op, scope, keys)
      if (verdict === "wait") {
        blocked.add(lane)
        continue
      }
      if (verdict !== "send") return null
      if (cipher) {
        const needsKey = hasOutdatedValues(op, cipher.generation) || (scope.isPersonal && hasPlainValues(op))
        // 書き換えた後に、ほかのタブが平文を積んだ
        if (needsKey && cipher.key && cipher.sealing) return null
        // 鍵が閉じていて、暗号の処理が要る（平文・前の世代の値・名前の照合で補うもの）
        if (!cipher.key && (needsKey || (scope.isPersonal && needsCompoundBackfill(op)))) {
          blocked.add(lane)
          continue
        }
      }
      picked.push(op)
      if (picked.length === limit) return picked
    }
    if (chunk.length < limit) return picked
  }
}

/** 待っている操作のあるグループ（同期の最初に、状態と鍵を取り直す） */
export async function groupsToConfirm(db: ShoppingMemosDB, keys: QueueKeys): Promise<string[]> {
  if (!keys.groups) return []
  const confirming: QueueKeys = { ...keys, unconfirmed: new Set() }
  const groupIds = new Set<string>()
  for (const op of await db.syncQueue.filter(({ status }) => UNSENT.has(status)).toArray()) {
    const scope = await scopeOfOperation(db, op)
    if (!scope.groupId) continue
    if (!keys.groups.isKnown(scope.groupId)) {
      groupIds.add(scope.groupId)
      continue
    }
    if (!keys.groups.isMember(scope.groupId)) continue
    if (op.status === "waitingForKey" || verdictOf(op, scope, confirming) === "wait") groupIds.add(scope.groupId)
  }
  return [...groupIds]
}

/** patch の値を元の鍵で解き、to の鍵で包み直す。解けなければ例外 */
async function resealPatch(
  op: SyncQueueItem,
  to: ValueKey | GroupValueKey,
  keyOf: (keyId: string) => GroupValueKey | null
): Promise<Record<string, unknown>> {
  const table = E2EE_TABLE_OF[op.entity]
  const patch = { ...op.patch }
  for (const column of E2EE_COLUMNS[table]) {
    const value = patch[column]
    if (typeof value !== "string") continue
    const cell = { table, column, rowId: op.entityId } as E2eeCell
    const envelope = parseE1Envelope(value)
    let plain = value
    // もう個人の鍵の値（前の世代のものは sealQueue が積み直す）
    if (envelope?.scope === "personal" && !("keyId" in to)) continue
    if (envelope) {
      const from = envelope.scope === "group" ? keyOf(envelope.keyId) : null
      if (!from) throw new Error("変更の値を解く鍵がありません")
      if ("keyId" in to && to.keyId === from.keyId) continue
      plain = await decryptValue(from, cell, value)
    }
    patch[column] = await sealChecked(to, cell, plain)
  }
  return patch
}

/** 包み直した後の操作。解けなければ null */
async function resealed(op: SyncQueueItem, scope: OperationScope, keys: QueueKeys): Promise<Partial<SyncQueueItem> | null> {
  const groups = keys.groups!
  try {
    if (!scope.isPersonal && groups.isMember(scope.groupId!)) {
      const groupId = scope.groupId!
      const key = groups.currentKey(groupId)
      // 値がない操作は、鍵が閉じていても送り直せる
      if (!key) return {}
      return { patch: op.patch && (await resealPatch(op, key, (keyId) => groups.keyOf(groupId, keyId))) }
    }
    const patch = op.patch && (await resealPatch(op, keys.personal!, groups.goneKey))
    // 消えたグループの中には作れないので、個人の行として作る
    if (patch && op.type === "create") delete patch.groupId
    return { patch, groupId: undefined, groupScoped: false }
  } catch {
    return null
  }
}

/**
 * 今の鍵で送れない操作を包み直して、送れるようにする。鍵を持っていない・壊れているものだけを、送信できなかった変更にする。
 * 一度送った操作は、サーバーが結果を ID で覚えているので、ID も替える（時刻と順は変えない）。
 * 暗号の処理はトランザクションの外でするので、その間に変わった操作はもう一度見る
 */
export async function resealQueue(db: ShoppingMemosDB, keys: QueueKeys): Promise<void> {
  if (!keys.groups) return
  for (;;) {
    let isOvertaken = false
    for (const op of await db.syncQueue.filter(({ status }) => UNSENT.has(status)).toArray()) {
      const scope = await scopeOfOperation(db, op)
      const verdict = verdictOf(op, scope, keys)
      if (verdict !== "reseal" && verdict !== "lost") continue
      const next = verdict === "reseal" ? await resealed(op, scope, keys) : null
      // 包み直している間に鍵が閉じた。解けない値とは限らないので、次の同期まで待たせる
      if (verdict === "reseal" && !next && !keys.groups.isReady()) continue
      await db.transaction("rw", db.syncQueue, async () => {
        const current = await db.syncQueue.get(op.id)
        if (JSON.stringify(current) !== JSON.stringify(op)) {
          isOvertaken = true
          return
        }
        if (!next) {
          const isLeft = scope.groupId !== undefined && !keys.groups!.isMember(scope.groupId) && !keys.groups!.isGone(scope.groupId)
          const lastError = isLeft ? "forbidden" : E2EE_WRITE_REJECTIONS.groupKeyOutdated
          await db.syncQueue.update(op.id, { status: "failed", lastError })
          return
        }
        const isSent = op.attempted === true
        await db.syncQueue.delete(op.id)
        await db.syncQueue.add({
          ...op,
          ...next,
          id: isSent ? crypto.randomUUID() : op.id,
          status: "pending",
          attempted: false,
          lastError: undefined,
        })
      })
    }
    if (!isOvertaken) return
  }
}

/**
 * 暗号化を始めたグループの操作に残った平文を、今の鍵で書き換える（切り替えの後）。未送信のものは送り直せる形にし、
 * 送信できなかった変更は、値だけを替えてそのまま残す（一覧に名前を出し、利用者が破棄するため）
 */
export async function sealGroupQueue(db: ShoppingMemosDB, keys: QueueKeys): Promise<void> {
  const { groups } = keys
  if (!groups) return
  await resealQueue(db, keys)
  for (const op of await db.syncQueue.filter((candidate) => candidate.status === "failed" && hasPlainValues(candidate)).toArray()) {
    const { groupId } = await scopeOfOperation(db, op)
    const isMoved = op.groupId !== undefined && op.groupId !== groupId
    const key = groupId && !isMoved && !groups.isRotating(groupId) ? groups.currentKey(groupId) : null
    if (!groupId || !key) continue
    // 平文と一緒に解けない値が入っている操作は、替えずに残す
    const patch = await resealPatch(op, key, (keyId) => groups.keyOf(groupId, keyId)).catch(() => null)
    if (!patch) continue
    await db.transaction("rw", db.syncQueue, async () => {
      const current = await db.syncQueue.get(op.id)
      if (JSON.stringify(current) === JSON.stringify(op)) await db.syncQueue.update(op.id, { patch })
    })
  }
}

const TO_WAIT = new Set<string>([E2EE_WRITE_REJECTIONS.groupKeyOutdated, E2EE_WRITE_REJECTIONS.plaintextRejected])

/** 再送への答え（duplicate）は「rejected:<理由>」の形で届く */
const reasonOf = (reason: string | undefined) => reason?.replace(/^rejected:/, "")

/** グループの鍵の値（`e1.g`）を個人の行に書こうとして断られたか（グループが消えた後） */
export const isGoneGroupRefusal = (op: SyncQueueItem, reason: string | undefined): boolean =>
  reasonOf(reason) === E2EE_WRITE_REJECTIONS.keyOutdated && groupKeyIdsOf(op).length > 0

/** 先の操作が断られたせいかもしれない断り（作るはずのリストがまだない、など） */
const TO_FOLLOW = new Set(["not_found", "invalid_reference"])

/**
 * 1 回の push で断られた操作を、鍵が合わなかったもの（送れなかった変更にせず、鍵を待つ）と、ほかの断りに分ける。
 * 鍵が合わずに断られた操作の後の、同じスコープの操作が、対象がないと断られたら、一緒に待たせて順に送り直す。
 * 積んだ順に呼ぶ。鍵を待たせるなら行のスコープ、ほかの断りなら null を返す
 */
export function createRefusalSorter(db: ShoppingMemosDB) {
  const refusedLanes = new Set<string>()
  return async (op: SyncQueueItem, received: string | undefined): Promise<OperationScope | null> => {
    const reason = reasonOf(received) ?? ""
    const isGone = isGoneGroupRefusal(op, received)
    const isFollower = refusedLanes.size > 0 && TO_FOLLOW.has(reason)
    if (!isGone && !isFollower && !TO_WAIT.has(reason)) return null
    const scope = await scopeOfOperation(db, op)
    const isRefused = isFollower ? refusedLanes.has(laneOf(scope)) : isGone || scope.groupId !== undefined
    if (!isRefused) return null
    refusedLanes.add(laneOf(scope))
    return scope
  }
}

/**
 * 所属から外れた、暗号化したグループの操作を待たせる（端末の行を消す前に呼ぶ）。グループが消えたのなら個人の行として
 * 送り直せ、抜けたのなら送れない。どちらかが分かるまで、サーバーには何も送らない。
 * どの操作にも、行が消えた後に見分けられるよう、グループの ID を付ける（前の版のアプリは付けていない）
 */
export async function holdOperationsOf(db: ShoppingMemosDB, groups: GroupKeyView, removed: readonly string[]): Promise<void> {
  if (removed.length === 0) return
  await db.transaction("rw", [db.syncQueue, db.tags, db.items, db.lists, db.listItems], async () => {
    for (const op of await db.syncQueue.where("status").anyOf([...UNSENT]).toArray()) {
      const { groupId } = await scopeOfOperation(db, op)
      if (!groupId || !removed.includes(groupId)) continue
      if (groups.isPlain(groupId)) {
        // 知らない間に切り替わってから消えたのかもしれない。印も付けない古い版の操作は、今までどおり個人の変更として扱う
        if (op.groupScoped && !op.groupId) await db.syncQueue.update(op.id, { groupId })
        continue
      }
      // 送ったが答えの届かなかった操作は、同じ ID で送り直して結果を確かめる
      const isResend = op.status === "pending" && op.attempted && !hasPlainValues(op)
      await db.syncQueue.update(op.id, { groupId, groupScoped: true, ...(isResend ? {} : { status: "waitingForKey" }) })
    }
  })
}
