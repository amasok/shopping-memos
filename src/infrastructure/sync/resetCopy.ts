import { entryGroupId, openPersonalRows } from "@/infrastructure/local/rowCipher"
import type { ListItem, ShoppingItem, ShoppingList, ShoppingMemosDB, Tag } from "@/lib/db"
import { getMeta } from "@/lib/db/meta"
import { existingUserDb, withSyncLock } from "@/lib/db/syncLock"
import { openOwnTags, sealMergePayload } from "@/lib/merge/mergeCipher"
import { buildMergePayload, splitMergeInput, type MergeInput } from "@/lib/merge/mergePayload"
import { applyTagIdMappings } from "@/lib/merge/applyTagIdMappings"
import { generateDeviceCopyKey, openDeviceCopy, sealDeviceCopy, type ValueKey } from "@/modules/e2ee/domain/crypto"
import { UNREADABLE_TEXT } from "@/modules/e2ee/domain/encryptedColumns"
import type { GroupKeyResetCopy } from "@/modules/e2ee/domain/groupKeyCopy"
import type { ResetCopy, ResetCopyPhase } from "@/modules/e2ee/domain/resetCopy"
import {
  discardGroupKeyResetCopy,
  openGoneGroupKeys,
  readGroupKeyResetCopy,
  saveGroupKeyResetCopy,
} from "./groupKeyResetCopy"
import { isPersonalOperation } from "./personalValues"

/**
 * 個人のデータの作り直しで、端末に残ったデータを失わないための写しと、その書き戻し（#299 の 3.7。design-recovery.md）
 *
 * - 写しは、新しい鍵での書き戻しがサーバーに届いたと確かめるまで消さない
 * - 端末の個人の行を消すのは retirePersonalData だけで、読める行なら、同じトランザクションで写しを置いてから消す
 * - 暗号化はトランザクションの外で行い、書くときに、読んだときから変わっていないことを確かめる
 *
 * `…Within` でない関数は、同期のロックの中で呼ぶ（ロックは取らない）
 */

/** 端末の個人の行（写しから戻したものは、日時が ISO の文字列） */
export interface PersonalRows {
  tags: Tag[]
  items: ShoppingItem[]
  lists: ShoppingList[]
  listItems: ListItem[]
}

const TABLES = ["tags", "items", "lists", "listItems"] as const

/** 前の作り直しのデータを、まだ書き戻していない */
export class ResetCopyUnresolvedError extends Error {
  constructor() {
    super("前の作り直しのデータが、まだ書き戻されていません")
    this.name = "ResetCopyUnresolvedError"
  }
}

/** 写しを端末に置けなかった（容量が足りないなど） */
export class ResetCopySaveError extends Error {
  constructor(options?: ErrorOptions) {
    super("この端末にデータの写しを残せませんでした", options)
    this.name = "ResetCopySaveError"
  }
}

// ---- 読み書き ----

const listeners = new Set<() => void>()

/** このタブで写しが変わったときに知らせる（画面用） */
export function subscribeResetCopy(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function notify(): void {
  for (const listener of listeners) listener()
}

export async function readResetCopy(db: ShoppingMemosDB): Promise<ResetCopy | null> {
  const record = await db.keyStore.get("resetCopy")
  return record?.id === "resetCopy" ? record : null
}

/** 写しが読んだときのままのときだけ、変えるか（null なら）消す。変えられたら true */
async function changeCopy(
  db: ShoppingMemosDB,
  revision: string,
  change: (copy: ResetCopy) => ResetCopy | null
): Promise<boolean> {
  const changed = await db.transaction("rw", db.keyStore, async () => {
    const copy = await readResetCopy(db)
    if (copy?.revision !== revision) return false
    const next = change(copy)
    if (next) await db.keyStore.put({ ...next, revision: crypto.randomUUID(), id: "resetCopy" })
    else await db.keyStore.delete("resetCopy")
    return true
  })
  if (changed) notify()
  return changed
}

const isWaiting = (phase: ResetCopyPhase) => phase === "waiting" || phase === "preparing"

const rowCountOf = (rows: PersonalRows) => TABLES.reduce((count, table) => count + rows[table].length, 0)

async function openRows(userId: string, copy: ResetCopy): Promise<PersonalRows> {
  return JSON.parse(await openDeviceCopy(copy.key, userId, copy.sealed)) as PersonalRows
}

async function sealRows(userId: string, rows: PersonalRows): Promise<Pick<ResetCopy, "key" | "sealed" | "rowCount" | "revision">> {
  const key = await generateDeviceCopyKey()
  const sealed = await sealDeviceCopy(key, userId, JSON.stringify(rows))
  return { key, sealed, rowCount: rowCountOf(rows), revision: crypto.randomUUID() }
}

/** 端末の個人の行（グループに属さない行。リストの商品は親のリストで決める） */
async function personalRowsOf(db: ShoppingMemosDB): Promise<PersonalRows> {
  const [tags, items, allLists, allListItems] = await Promise.all([
    db.tags.toArray(),
    db.items.toArray(),
    db.lists.toArray(),
    db.listItems.toArray(),
  ])
  const listOf = new Map(allLists.map((list) => [list.id, list]))
  return {
    tags: tags.filter((tag) => !tag.groupId),
    items: items.filter((item) => !item.groupId),
    lists: allLists.filter((list) => !list.groupId),
    listItems: allListItems.filter((item) => !entryGroupId(item, listOf.get(item.listId))),
  }
}

interface Snapshot {
  dataGeneration: number | undefined
  copy: ResetCopy | null
  rows: PersonalRows
}

/** 端末の今の状態。呼び出し元のトランザクションの中でも外でも使える */
function snapshotOf(db: ShoppingMemosDB): Promise<Snapshot> {
  return db.transaction("r", [db.tags, db.items, db.lists, db.listItems, db.meta, db.keyStore], async () => ({
    dataGeneration: await getMeta(db, "dataGeneration"),
    copy: await readResetCopy(db),
    rows: await personalRowsOf(db),
  }))
}

const isSame = (a: Snapshot, b: Snapshot) =>
  a.dataGeneration === b.dataGeneration &&
  a.copy?.revision === b.copy?.revision &&
  JSON.stringify(a.rows) === JSON.stringify(b.rows)

/**
 * 端末の行の `e1.` を解く（トランザクションの外で呼ぶ）。もうないグループの鍵の値も、その鍵を持っていれば解く（#300）。
 * 鍵がないか、解けない値は「（読めない値）」になる
 */
async function openPersonalData(
  db: ShoppingMemosDB,
  userId: string,
  key: ValueKey | null,
  rows: PersonalRows
): Promise<PersonalRows> {
  const groups = key && (await openGoneGroupKeys(db, userId, key))
  const [tags, items, lists, listItems] = await Promise.all([
    openPersonalRows(key, "tags", rows.tags, groups),
    openPersonalRows(key, "items", rows.items, groups),
    openPersonalRows(key, "lists", rows.lists, groups),
    openPersonalRows(key, "listItems", rows.listItems, groups),
  ])
  return { tags, items, lists, listItems }
}

/** 名前を解けなかったリストを書き戻すときの名前 */
export const UNREADABLE_LIST_NAME = "名前を読めなかったリスト"

/** 読めない値を写さない。前の写しに同じ行があれば、そちらを使う */
function readableRows(rows: PersonalRows, previous: PersonalRows | null): PersonalRows {
  const isUnreadable = (row: object) => Object.values(row).includes(UNREADABLE_TEXT)
  const blank = <T extends { memo?: string }>(row: T): T => (row.memo === UNREADABLE_TEXT ? { ...row, memo: undefined } : row)
  function pick<T extends { id: string }>(current: T[], before: T[] | undefined, fallback: (row: T) => T | null): T[] {
    return current.flatMap((row) => {
      if (!isUnreadable(row)) return [row]
      const kept = before?.find((old) => old.id === row.id) ?? fallback(row)
      return kept ? [kept] : []
    })
  }
  return {
    tags: pick(rows.tags, previous?.tags, () => null),
    items: pick(rows.items, previous?.items, (row) => (row.name === UNREADABLE_TEXT ? null : blank(row))),
    // 名前の読めないリストも、中の商品のために残す（「読めない値」の文字は送らないので、仮の名前にする）
    lists: pick(rows.lists, previous?.lists, (row) => ({
      ...row,
      name: row.name === UNREADABLE_TEXT ? UNREADABLE_LIST_NAME : row.name,
      location: row.location === UNREADABLE_TEXT ? undefined : row.location,
    })),
    listItems: pick(rows.listItems, previous?.listItems, (row) => (row.name === UNREADABLE_TEXT ? null : blank(row))),
  }
}

/** 同じ ID の行は over のほうを使って合わせる */
function unionRows(base: PersonalRows, over: PersonalRows): PersonalRows {
  const union = <T extends { id: string }>(a: T[], b: T[]): T[] => {
    const ids = new Set(b.map((row) => row.id))
    return [...a.filter((row) => !ids.has(row.id)), ...b]
  }
  return {
    tags: union(base.tags, over.tags),
    items: union(base.items, over.items),
    lists: union(base.lists, over.lists),
    listItems: union(base.listItems, over.listItems),
  }
}

/** 今の写しの中身。壊れていて解けなければ null（端末の行のほうを使う） */
const previousRowsOf = (userId: string, copy: ResetCopy | null): Promise<PersonalRows | null> =>
  copy ? openRows(userId, copy).catch(() => null) : Promise.resolve(null)

// ---- 写す ----

/**
 * 端末の個人の行を写す（鍵が開いているときだけ呼ぶ）。待っている写しがあれば、今の内容に替える。
 * まだ書き戻していない写し（ask・restore・failed）には触れない。写すものがなければ null。
 * requesting は、これから申し込むとき（申し込みが届くまで「準備中」にし、ほかのタブに片づけさせない）
 */
export async function saveResetCopy(
  db: ShoppingMemosDB,
  userId: string,
  key: ValueKey,
  requesting = false
): Promise<ResetCopy | null> {
  const generation = key.version
  for (;;) {
    const before = await snapshotOf(db)
    const { copy } = before
    if (copy && (!isWaiting(copy.phase) || copy.generation !== generation)) return copy
    // ほかのタブが、もう新しい世代に替えた
    if (before.dataGeneration !== undefined && before.dataGeneration !== generation) return copy
    if (rowCountOf(before.rows) === 0) return copy
    const opened = await openPersonalData(db, userId, key, before.rows)
    const rows = readableRows(opened, await previousRowsOf(userId, copy))
    if (rowCountOf(rows) === 0) return copy
    const next: ResetCopy = {
      phase: requesting ? "preparing" : (copy?.phase ?? "preparing"),
      generation,
      createdAt: copy && !requesting ? copy.createdAt : new Date(),
      ...(await sealRows(userId, rows)),
    }
    const saved = await db.transaction("rw", [db.tags, db.items, db.lists, db.listItems, db.meta, db.keyStore], async () => {
      if (!isSame(before, await snapshotOf(db))) return false
      await db.meta.put({ key: "dataGeneration", value: generation })
      await db.keyStore.put({ ...next, id: "resetCopy" })
      return true
    })
    if (!saved) continue
    notify()
    return next
  }
}

/** 作り直しの申し込みの状態を読む API（キャッシュを使わないもの） */
export interface ResetStatusApi {
  getKeySet(): Promise<{ generation: number; resetExecuteAfter?: Date | string | null } | null>
}

/** 写しを置いてから申し込みが届くまでに、かかりうる長さ */
const REQUEST_GRACE_MS = 10 * 60 * 1000

/**
 * 待っている写しを、サーバーの申し込みに合わせる。取り消されていれば（鍵を持つ人がいるので）写しを消す。
 * 期限切れでは、申し込みの日付が残るので消さない。写しを読んだ後にサーバーを読むので、古い答えでは消えない。
 * 置いたばかりの準備中の写しは、ほかのタブがいま申し込んでいるかもしれないので（Web Locks のない環境）、
 * 申し込んだ本人（requested）だけが消す
 */
export async function settleResetCopy(
  db: ShoppingMemosDB,
  api: ResetStatusApi,
  requested = false
): Promise<ResetCopy | null> {
  const copy = await readResetCopy(db)
  if (!copy || !isWaiting(copy.phase)) return copy
  const keySet = await api.getKeySet()
  if (keySet?.generation !== copy.generation) return copy
  if (keySet.resetExecuteAfter === null) {
    const mayBeRequesting = copy.phase === "preparing" && Date.now() - copy.createdAt.getTime() < REQUEST_GRACE_MS
    if (requested || !mayBeRequesting) await changeCopy(db, copy.revision, () => null)
  } else if (copy.phase === "preparing") await changeCopy(db, copy.revision, (c) => ({ ...c, phase: "waiting" }))
  return readResetCopy(db)
}

/** グループの鍵の写しも、同じように片づける（申し込みが取り消されていれば消す。#300） */
async function settleGroupKeys(
  db: ShoppingMemosDB,
  userId: string,
  api: ResetStatusApi,
  requested = false
): Promise<GroupKeyResetCopy | null> {
  const copy = await readGroupKeyResetCopy(db)
  if (!copy) return null
  const keySet = await api.getKeySet()
  if (keySet?.generation !== copy.generation || keySet.resetExecuteAfter !== null) return copy
  if (!requested && Date.now() - copy.createdAt.getTime() < REQUEST_GRACE_MS) return copy
  await discardGroupKeyResetCopy(db, userId, copy.generation)
  return null
}

export async function settleResetCopyWithin(userId: string, api: ResetStatusApi): Promise<void> {
  await withSyncLock(userId, async () => {
    const db = await existingUserDb(userId)
    if (!db) return
    await settleResetCopy(db, api)
    await settleGroupKeys(db, userId, api)
  })
}

/**
 * 作り直しを申し込む。鍵が開いていれば、先に端末のデータを写す（申し込みの後で閉じても、写しが残るように）。
 * key は開いている鍵（閉じていれば null）。withoutCopy は、写しを置けない端末で利用者が選んだとき
 */
export async function requestResetWithCopy(
  userId: string,
  options: { key: ValueKey | null; withoutCopy: boolean; request: () => Promise<unknown>; isRefused: (error: unknown) => boolean },
  api: ResetStatusApi
): Promise<void> {
  await withSyncLock(userId, async () => {
    const db = await existingUserDb(userId)
    if (db) {
      const existing = await readResetCopy(db)
      if (existing && !isWaiting(existing.phase)) throw new ResetCopyUnresolvedError()
      if (options.key && !options.withoutCopy) {
        try {
          await saveResetCopy(db, userId, options.key, true)
          await saveGroupKeyResetCopy(db, userId, options.key, true)
        } catch (cause) {
          throw new ResetCopySaveError({ cause })
        }
      }
    }
    const settle = async (target: ShoppingMemosDB) => {
      await settleResetCopy(target, api, true)
      await settleGroupKeys(target, userId, api, true)
    }
    try {
      await options.request()
    } catch (error) {
      // 断られたと分かったときだけ、確かめ直して片づける。届いたか分からなければ、写しを残す
      if (db && options.isRefused(error)) await settle(db).catch(() => {})
      throw error
    }
    if (db) await settle(db).catch(() => {})
  })
}

// ---- 古い世代の行の片づけ ----

/**
 * サーバーの世代が進んでいたら（作り直されていたら）、端末に残った前の世代の個人の行・個人の変更・鍵を片づける。
 * グループの行と変更は残す。key（前の世代の鍵）が開いていれば、解いて、消す前に写し、
 * 自分で申し込んで待っていた写しは書き戻しに、そうでなければ、書き戻すかを聞く状態にする。
 * 開いていなければ（null）、前からある写しだけを残す
 */
export async function retirePersonalData(
  db: ShoppingMemosDB,
  userId: string,
  generation: number,
  key: ValueKey | null
): Promise<void> {
  for (;;) {
    const before = await snapshotOf(db)
    const { dataGeneration, copy } = before
    if (dataGeneration !== undefined && dataGeneration >= generation) return
    const hasRows = rowCountOf(before.rows) > 0
    if (dataGeneration === undefined && (generation === 1 || (!copy && !hasRows))) {
      // 初めて世代を記録する。片づけるものはない
      const recorded = await db.transaction("rw", db.meta, async () => {
        if ((await getMeta(db, "dataGeneration")) !== undefined) return false
        await db.meta.put({ key: "dataGeneration", value: generation })
        return true
      })
      if (recorded) return
      continue
    }
    if (key) await saveGroupKeyResetCopy(db, userId, key)
    // 世代を記録する前（段階 3 の前）からの行は、鍵で守っていなかったので、鍵が閉じていても黙って消さない
    const keepsRows = hasRows && (key !== null || dataGeneration === undefined)
    const previous = keepsRows ? await previousRowsOf(userId, copy) : null
    let next: ResetCopy | null = copy
    if (keepsRows) {
      const current = readableRows(await openPersonalData(db, userId, key, before.rows), previous)
      // 待っていた写しは端末の今の内容に替える（消した商品を戻さない）。書き戻し終えていない写しには足す
      const rows = previous && copy && !isWaiting(copy.phase) ? unionRows(previous, current) : current
      if (rowCountOf(rows) > 0) {
        next = {
          phase: copy?.phase ?? "ask",
          generation: generation - 1,
          createdAt: copy?.createdAt ?? new Date(),
          ...(await sealRows(userId, rows)),
        }
      }
    }
    if (next && isWaiting(next.phase)) next = { ...next, phase: "restore" }
    if (next) next = { ...next, generation: generation - 1, revision: crypto.randomUUID() }

    const tables = [db.tags, db.items, db.lists, db.listItems, db.syncQueue, db.meta, db.keyStore]
    const done = await db.transaction("rw", tables, async () => {
      if (!isSame(before, await snapshotOf(db))) return false
      const personalOps: string[] = []
      for (const op of await db.syncQueue.toArray()) if (await isPersonalOperation(db, op)) personalOps.push(op.id)
      await db.syncQueue.bulkDelete(personalOps)
      for (const table of TABLES) await db.table(table).bulkDelete(before.rows[table].map((row) => row.id))
      await db.meta.delete("cursor")
      await db.meta.bulkPut([
        { key: "cursorEpoch", value: crypto.randomUUID() },
        { key: "dataGeneration", value: generation },
      ])
      if (next) await db.keyStore.put({ ...next, id: "resetCopy" })
      const stored = await db.keyStore.get("key")
      if (stored?.id === "key" && stored.generation < generation) await db.keyStore.delete("key")
      return true
    })
    if (!done) continue
    notify()
    return
  }
}

/** 同期のロックを取って retirePersonalData をする。片づけるものがなければ、ロックを待たない */
export async function retireUserData(userId: string, generation: number, key: ValueKey | null): Promise<void> {
  const db = await existingUserDb(userId)
  if (!db) return
  const recorded = await getMeta(db, "dataGeneration")
  if (recorded !== undefined && recorded >= generation) return
  await withSyncLock(userId, async () => {
    const current = await existingUserDb(userId)
    if (current) await retirePersonalData(current, userId, generation, key)
  })
}

// ---- 書き戻し ----

export interface ResetCopyTransport extends ResetStatusApi {
  getTags(): Promise<{ id: string; name: string }[]>
  merge(data: MergeInput): Promise<{
    mergeResult: { notImportedCount: number }
    idMappings?: { entity: string; localId: string; serverId: string }[]
  }>
}

/**
 * 写しを、新しい鍵で暗号化してサーバーに書き戻す。全部届いたら、写しと端末だけの鍵を消す。
 * 途中で失敗したら例外で、写しは残る（次の同期で最初から送り直す。届いていた行は、サーバーが取り込み済みとして数える）
 */
export async function restoreResetCopy(
  db: ShoppingMemosDB,
  userId: string,
  key: ValueKey,
  migrated: boolean,
  transport: ResetCopyTransport
): Promise<void> {
  const copy = await readResetCopy(db)
  if (copy?.phase !== "restore" || key.version <= copy.generation) return
  const fail = (failedCount: number) => changeCopy(db, copy.revision, (c) => ({ ...c, phase: "failed", failedCount }))
  let rows: PersonalRows
  try {
    rows = await openRows(userId, copy)
  } catch {
    await fail(copy.rowCount)
    return
  }
  const listIds = new Set(rows.lists.map((list) => list.id))
  const ownTags = await openOwnTags(key, await transport.getTags(), migrated)
  // 親のリストのない商品は、画面にも出ていなかったので送らない
  const { payload } = buildMergePayload(
    { ...rows, listItems: rows.listItems.filter((item) => listIds.has(item.listId)) },
    ownTags
  )
  const tagIdMap = new Map<string, string>()
  let failedCount = 0
  // 履歴は送らない。購入日と場所はリストの行に入っていて、履歴はすでにあるリストを上書きするので、
  // 送り直しや 2 台目の書き戻しで、書き戻した後の変更（履歴の取り消しなど）を古い内容に戻してしまう
  for (const chunk of splitMergeInput(await sealMergePayload(key, { ...payload, history: [] }))) {
    const result = await transport.merge(applyTagIdMappings(chunk, tagIdMap))
    for (const { entity, localId, serverId } of result.idMappings ?? []) {
      if (entity === "tag") tagIdMap.set(localId, serverId)
    }
    failedCount += result.mergeResult.notImportedCount
  }
  if (failedCount > 0) {
    // 送っている間にまた作り直されたのなら、次の世代の鍵で送り直す
    if ((await transport.getKeySet())?.generation === key.version) await fail(failedCount)
    return
  }
  const restored = await db.transaction("rw", [db.keyStore, db.meta], async () => {
    if ((await readResetCopy(db))?.revision !== copy.revision) return false
    await db.keyStore.delete("resetCopy")
    // 書き戻した行を、最初から読み直す
    await db.meta.delete("cursor")
    await db.meta.put({ key: "cursorEpoch", value: crypto.randomUUID() })
    return true
  })
  if (restored) notify()
}

/** 申し込みを待っている間、写しを端末の今の内容に合わせる（申し込みの後の変更も失わないように） */
export async function refreshResetCopy(
  db: ShoppingMemosDB,
  userId: string,
  key: ValueKey,
  api: ResetStatusApi
): Promise<void> {
  const copy = await settleResetCopy(db, api)
  const isRequested = copy?.phase === "waiting" && copy.generation === key.version
  if (isRequested) await saveResetCopy(db, userId, key)
  const groupKeys = await settleGroupKeys(db, userId, api)
  if (isRequested || groupKeys?.generation === key.version) await saveGroupKeyResetCopy(db, userId, key)
}

// ---- 画面から ----

/** 画面に出す分（鍵と中身は渡さない） */
export type ResetCopyView = Pick<ResetCopy, "phase" | "generation" | "revision" | "rowCount" | "failedCount">

export async function readResetCopyView(userId: string): Promise<ResetCopyView | null> {
  const db = await existingUserDb(userId)
  const copy = db ? await readResetCopy(db) : null
  if (!copy) return null
  const { phase, generation, revision, rowCount, failedCount } = copy
  return { phase, generation, revision, rowCount, failedCount }
}

/** 書き戻すかの答え（ask・failed のとき）。見ていた写しから変わっていたら何もしない */
export async function resolveResetCopy(userId: string, view: ResetCopyView, answer: "restore" | "discard"): Promise<void> {
  await withSyncLock(userId, async () => {
    const db = await existingUserDb(userId)
    if (!db) return
    await changeCopy(db, view.revision, (copy) =>
      answer === "discard" ? null : { ...copy, phase: "restore", failedCount: undefined }
    )
    // 変わっていたときも、画面に読み直させる
    notify()
  })
  if (answer === "restore") for (const listener of restoreListeners) listener()
}

const restoreListeners = new Set<() => void>()

/** 書き戻すと選ばれたときに知らせる（同期を始めるため） */
export function onRestoreRequested(listener: () => void): () => void {
  restoreListeners.add(listener)
  return () => restoreListeners.delete(listener)
}
