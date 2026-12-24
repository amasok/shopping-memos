import { E2EE_TABLE_OF_ROWS } from "@/infrastructure/local/rowCipher"
import type { ShoppingMemosDB, SyncQueueItem } from "@/lib/db"
import { getMeta } from "@/lib/db/meta"
import type { GroupKeyView } from "@/modules/e2ee/application/client/groupKeyring"
import { hasPlaintext, hideEncrypted, openRecord, sealRecord } from "@/modules/e2ee/application/client/recordCipher"
import type { GroupValueKey, ValueKey } from "@/modules/e2ee/domain/crypto"
import { E2EE_COLUMNS, UNREADABLE_TEXT, type E2eeTable } from "@/modules/e2ee/domain/encryptedColumns"
import { E2EE_WRITE_REJECTIONS, parseE1Envelope, parsePersonalEnvelope } from "@/shared/schemas/e2ee"
import type { SyncPullEntity, SyncPushEntity } from "@/shared/schemas/sync"
import { TABLE_OF, isTombstone, type ServerChanges, type ServerRow } from "./applyServerRows"

/**
 * 同期での、個人の行の値の扱い（#299。design-migration.md「移行の進め方」と design-local.md「段階 4」）。
 * 個人の行はグループに属さない行。リストの商品だけは、自分の groupId ではなく親のリストで決める（サーバーと同じ）
 */

/** キューの entity の、暗号化した値の置き場所のテーブル（SQL の名前） */
export const E2EE_TABLE_OF: Record<SyncPushEntity, E2eeTable> = {
  item: "items",
  tag: "tags",
  list: "shopping_lists",
  listItem: "list_items",
}

export const ROW_TABLES = ["tags", "items", "lists", "listItems"] as const

/** 操作のパッチに、暗号化する列の平文があるか（個人の行かは見ない） */
export const hasPlainValues = (op: SyncQueueItem) => op.patch !== undefined && hasPlaintext(E2EE_TABLE_OF[op.entity], op.patch)

/** 操作の対象の行のスコープ。groupId は、グループの行と分かっても、どのグループか分からなければ空 */
export type OperationScope = { isPersonal: true; groupId?: undefined } | { isPersonal: false; groupId?: string }

const scopeOfGroup = (groupId: string | undefined): OperationScope =>
  groupId ? { isPersonal: false, groupId } : { isPersonal: true }

/**
 * 操作の対象が個人の行か、どのグループの行か。端末の行 → 積んだときの印 → 作成のパッチ → キューに残った作成、の順に見る。
 * わからなければ個人とみなす（グループの行ならサーバーが断るだけで、平文は漏れない）
 */
export async function scopeOfOperation(db: ShoppingMemosDB, op: SyncQueueItem): Promise<OperationScope> {
  // 消えたグループの操作を、個人の行への操作として包み直した（groupQueue.ts）。同じ行のほかの操作の印で、元に戻さない
  if (op.groupScoped === false) return { isPersonal: true }
  let entityId: unknown = op.entityId
  let row: { groupId?: string } | undefined
  if (op.entity === "listItem") {
    entityId = (await db.listItems.get(op.entityId))?.listId ?? op.patch?.listId
    row = typeof entityId === "string" ? await db.lists.get(entityId) : undefined
  } else {
    row = await db.table<{ groupId?: string }>(TABLE_OF[op.entity]).get(op.entityId)
  }
  if (row) return scopeOfGroup(row.groupId)
  if (op.groupId) return scopeOfGroup(op.groupId)
  const queued = typeof entityId === "string" ? await db.syncQueue.where("entityId").equals(entityId).toArray() : []
  const groupIds = queued.map((q) => q.groupId ?? (q.type === "create" ? q.patch?.groupId : undefined))
  const groupId = groupIds.find((id): id is string => typeof id === "string" && id !== "")
  if (groupId) return scopeOfGroup(groupId)
  return op.groupScoped || queued.some((q) => q.groupScoped) ? { isPersonal: false } : { isPersonal: true }
}

/** 個人の行への操作か */
export async function isPersonalOperation(db: ShoppingMemosDB, op: SyncQueueItem): Promise<boolean> {
  return (await scopeOfOperation(db, op)).isPersonal
}

/** 送る前に暗号化しなければならない操作か（個人の行の平文がある） */
export async function needsSealing(db: ShoppingMemosDB, op: SyncQueueItem): Promise<boolean> {
  return hasPlainValues(op) && (await isPersonalOperation(db, op))
}

/**
 * 前の世代の鍵で暗号化した値がある、これから送る操作か。作り直しに気づく前のほかのタブが積んだもので、
 * そのままではサーバーに断られる
 */
export function hasOutdatedValues(op: SyncQueueItem, generation: number): boolean {
  if (op.status === "failed" && !op.lastError?.endsWith(E2EE_WRITE_REJECTIONS.keyOutdated)) return false
  return E2EE_COLUMNS[E2EE_TABLE_OF[op.entity]].some((column) => {
    const value = op.patch?.[column]
    return typeof value === "string" && (parsePersonalEnvelope(value)?.version ?? generation) < generation
  })
}

/**
 * 前の世代の値を、端末の行の今の値（今の世代の `e1.` か平文）に置き換えて積み直す。サーバーは断った操作を ID で
 * 覚えているので、ID も替える。端末に行がないか、読めない値・ほかの世代の値なら、送れない変更（failed）として残す
 */
async function requeueOutdated(db: ShoppingMemosDB, key: ValueKey): Promise<void> {
  await db.transaction("rw", [db.syncQueue, db.tags, db.items, db.lists, db.listItems], async () => {
    for (const op of await db.syncQueue.filter((candidate) => hasOutdatedValues(candidate, key.version)).toArray()) {
      const row = await db.table<Record<string, unknown>>(TABLE_OF[op.entity]).get(op.entityId)
      const patch = { ...op.patch }
      let readable = row !== undefined
      for (const column of E2EE_COLUMNS[E2EE_TABLE_OF[op.entity]]) {
        if (typeof patch[column] !== "string") continue
        const value = row?.[column]
        const version = typeof value === "string" ? parsePersonalEnvelope(value)?.version : undefined
        if (value === UNREADABLE_TEXT || (version !== undefined && version !== key.version)) readable = false
        else patch[column] = value ?? null
      }
      if (!readable) {
        await db.syncQueue.update(op.id, { status: "failed", lastError: E2EE_WRITE_REJECTIONS.keyOutdated })
        continue
      }
      await db.syncQueue.delete(op.id)
      await db.syncQueue.add({
        ...op,
        id: crypto.randomUUID(),
        patch,
        status: "pending",
        attempted: false,
        lastError: undefined,
      })
    }
  })
}

/**
 * キューの未送信・送信できなかった操作のうち、個人の行の平文をすべて `e1.` に書き換える。
 * 暗号化はトランザクションの外でするので、その間に値が変わった操作は書き戻さず、もう一度見る
 */
export async function sealQueue(db: ShoppingMemosDB, key: ValueKey): Promise<void> {
  await requeueOutdated(db, key)
  for (;;) {
    const candidates = await db.syncQueue.filter(hasPlainValues).toArray()
    const targets: SyncQueueItem[] = []
    for (const op of candidates) if (await needsSealing(db, op)) targets.push(op)
    if (targets.length === 0) return
    for (const op of targets) {
      const patch = await sealRecord(key, E2EE_TABLE_OF[op.entity], op.entityId, op.patch!)
      await db.transaction("rw", db.syncQueue, async () => {
        const current = await db.syncQueue.get(op.id)
        if (current && JSON.stringify(current.patch) === JSON.stringify(op.patch)) {
          await db.syncQueue.update(op.id, { patch })
        }
      })
    }
  }
}

const groupIdOf = (row: ServerRow | undefined) => (typeof row?.groupId === "string" ? row.groupId : undefined)

/** サーバーの行の、グループの ID（個人の行なら空）。親のリストがまだ届いていない商品は、自分の groupId で決める */
async function rowGroupsOf(
  db: ShoppingMemosDB,
  changes: Partial<ServerChanges>
): Promise<Map<ServerRow, string | undefined>> {
  const lists = new Map((changes.lists ?? []).map((list) => [String(list.id), list]))
  const groups = new Map<ServerRow, string | undefined>()
  for (const table of ROW_TABLES) {
    for (const row of changes[table] ?? []) {
      let scope: ServerRow = row
      if (table === "listItems") {
        const listId = String(row.listId)
        scope = lists.get(listId) ?? ((await db.lists.get(listId)) as ServerRow | undefined) ?? row
      }
      groups.set(row, groupIdOf(scope) || undefined)
    }
  }
  return groups
}

/** サーバーの行に、個人の行の平文があるか（消えた行は見ない） */
export async function hasPersonalPlaintext(db: ShoppingMemosDB, changes: Partial<ServerChanges>): Promise<boolean> {
  const groupOf = await rowGroupsOf(db, changes)
  return ROW_TABLES.some((table) =>
    (changes[table] ?? []).some(
      (row) => !groupOf.get(row) && !isTombstone(row) && hasPlaintext(E2EE_TABLE_OF_ROWS[table], row)
    )
  )
}

/** 暗号化する列の平文を「（読めない値）」にする（`e1.` の値はそのまま） */
function hidePlaintext(table: E2eeTable, row: ServerRow): ServerRow {
  const hidden = { ...row }
  for (const column of E2EE_COLUMNS[table]) if (hasPlaintext(table, { [column]: row[column] })) hidden[column] = UNREADABLE_TEXT
  return hidden
}

/** 行の値の、グループの鍵の ID */
function groupKeyIdsOf(table: E2eeTable, row: ServerRow): string[] {
  return E2EE_COLUMNS[table].flatMap((column) => {
    const value = row[column]
    const envelope = typeof value === "string" ? parseE1Envelope(value) : null
    return envelope?.scope === "group" ? [envelope.keyId] : []
  })
}

/** グループの行の、グループの鍵の値でない `e1.` を「（読めない値）」にする */
function hideForeign(table: E2eeTable, row: ServerRow): ServerRow {
  const hidden = hideEncrypted(table, row)
  for (const column of E2EE_COLUMNS[table]) {
    const value = row[column]
    if (typeof value === "string" && parseE1Envelope(value)?.scope === "group") hidden[column] = value
  }
  return hidden
}

/**
 * サーバーの行を、端末の DB に入れる形にする（#299 の段階 4。反映のトランザクションの外で呼ぶ）。個人の行は、
 * - `e1.` の値は、解かずにそのまま入れる（鍵が閉じていても入る）
 * - 平文は、migrated なら「（読めない値）」にし、そうでなければ暗号化する（sealing が false なら、まだ平文のまま）。
 *   鍵が閉じている（key が null）と暗号化できないので、入れずに飛ばして held を true にする。削除は値が要らないので反映する
 *
 * グループの行（#300）は、グループの鍵の値（`e1.g`）だけをそのまま入れる（鍵を持っていなくても入れ、受け取ったら読める）。
 * ほかの `e1.` と、切り替え済みと知っているグループの平文は「（読めない値）」にする。
 * goneKeyIds は、個人の行に残った `e1.g`（もうないグループの値）の鍵の ID
 */
export async function toStoredChanges<T extends Partial<ServerChanges>>(
  db: ShoppingMemosDB,
  changes: T,
  {
    key,
    sealing,
    migrated,
    groups = null,
  }: {
    key: ValueKey | null
    sealing: boolean
    migrated: boolean
    groups?: Pick<GroupKeyView, "isEncrypted"> | null
  }
): Promise<{ changes: T; held: boolean; goneKeyIds: string[] }> {
  const groupOf = await rowGroupsOf(db, changes)
  const stored: Partial<ServerChanges> = {}
  const goneKeyIds = new Set<string>()
  let held = false
  for (const table of ROW_TABLES) {
    const name = E2EE_TABLE_OF_ROWS[table]
    const rows = await Promise.all(
      (changes[table] ?? []).map((row): ServerRow | null | Promise<ServerRow> => {
        if (isTombstone(row)) return row
        const groupId = groupOf.get(row)
        if (groupId) {
          const groupRow = hideForeign(name, row)
          return groups?.isEncrypted(groupId) ? hidePlaintext(name, groupRow) : groupRow
        }
        for (const keyId of groupKeyIdsOf(name, row)) goneKeyIds.add(keyId)
        if (!hasPlaintext(name, row)) return row
        if (!key) return null
        if (migrated) return hidePlaintext(name, row)
        return sealing ? sealRecord(key, name, String(row.id), row) : row
      })
    )
    held ||= rows.includes(null)
    if (changes[table]) stored[table] = rows.filter((row) => row !== null)
  }
  return { changes: stored as T, held, goneKeyIds: [...goneKeyIds] }
}

// ---- 端末の行 ----

/** 1 回のトランザクションで書き換える行の数（画面の書き込みを長く待たせない） */
const SEAL_BATCH = 200
/** ほかの書き込みと重なり続けたら、残りは次の同期に任せる */
const MAX_SEAL_ROUNDS = 100

type StoredRow = ServerRow & { id: string }

/** 端末の行の、暗号化する列の平文（なければ null）。解けなかった値の代わりの文字は、暗号化しない */
function plainValuesOf(table: SyncPullEntity, row: ServerRow): Record<string, string> | null {
  const name = E2EE_TABLE_OF_ROWS[table]
  const values: Record<string, string> = {}
  for (const column of E2EE_COLUMNS[name]) {
    const value = row[column]
    if (typeof value === "string" && value !== UNREADABLE_TEXT && hasPlaintext(name, { [column]: value })) values[column] = value
  }
  return Object.keys(values).length > 0 ? values : null
}

/** 行のスコープ（グループの ID。個人の行なら空）の鍵。そのスコープの行を書き換えないなら null */
type ScopeKeyOf = (groupId: string | undefined) => ValueKey | GroupValueKey | null

interface PlaintextRow {
  table: SyncPullEntity
  id: string
  groupId: string | undefined
  values: Record<string, string>
}

/** 端末の、書き換える鍵のあるスコープの行のうち、平文の値があるもの（limit 件まで） */
async function plaintextRows(db: ShoppingMemosDB, limit: number, keyOf: ScopeKeyOf): Promise<PlaintextRow[]> {
  const listGroups = new Map<string, string | undefined>()
  await db.lists.each((list) => void listGroups.set(list.id, list.groupId || undefined))
  const scopeOf = (table: SyncPullEntity, row: StoredRow) => {
    const listId = String(row.listId)
    return table === "listItems" && listGroups.has(listId) ? listGroups.get(listId) : groupIdOf(row) || undefined
  }
  const found: PlaintextRow[] = []
  for (const table of ROW_TABLES) {
    const rows = await db
      .table<StoredRow>(table)
      .filter((row) => keyOf(scopeOf(table, row)) !== null && plainValuesOf(table, row) !== null)
      .limit(limit - found.length)
      .toArray()
    for (const row of rows) found.push({ table, id: row.id, groupId: scopeOf(table, row), values: plainValuesOf(table, row)! })
    if (found.length >= limit) break
  }
  return found
}

/** 暗号化して解いた後の形。絵文字の途中で切れた文字は、UTF-8 にできないので「�」になる */
const asUtf8 = (value: string) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(new TextEncoder().encode(value))

/**
 * 端末の行の平文を、行のスコープの鍵で書き換える（サーバーには送らない）。
 * 途中で止まっても、次の同期で残りから続く。暗号化はトランザクションの外でするので、書くときに、値もグループも
 * 読んだときから変わっていないことを確かめる。変わっていた行は、読み直してもう一度見る。
 * isRetired は、書くトランザクションの中で、この鍵で書いてはいけなくなったかを確かめる
 */
async function sealRows(
  db: ShoppingMemosDB,
  keyOf: ScopeKeyOf,
  shouldStop: () => boolean,
  isRetired: () => Promise<boolean> = async () => false
): Promise<void> {
  const tables = [db.tags, db.items, db.lists, db.listItems, db.meta]
  for (let round = 0; round < MAX_SEAL_ROUNDS && !shouldStop(); round++) {
    const rows = await db.transaction("r", tables, () => plaintextRows(db, SEAL_BATCH, keyOf))
    if (rows.length === 0) return
    const sealed = await Promise.all(
      rows.map(async (row) => {
        const name = E2EE_TABLE_OF_ROWS[row.table]
        const key = keyOf(row.groupId)
        // 読んだ後に鍵が閉じた
        if (!key) return { ...row, sealed: null }
        const values = await sealRecord(key, name, row.id, row.values)
        // 解いて元の値に戻ることを確かめる（戻せない値で、ただ 1 つの値を上書きしないため）
        const opened = await openRecord(key, name, row.id, values, true)
        const isSame = Object.entries(row.values).every(([column, value]) => opened[column] === asUtf8(value))
        if (!isSame) throw new Error("端末のデータを暗号化できませんでした")
        return { ...row, sealed: values }
      })
    )
    const isStopped = await db.transaction("rw", tables, async () => {
      if (await isRetired()) return true
      const current = await currentRows(db, sealed)
      const groupOf = await rowGroupsOf(db, current)
      for (const { table, id, groupId, values, sealed: next } of sealed) {
        const row = current[table]!.find((candidate) => candidate.id === id)
        if (!next || !row || groupOf.get(row) !== groupId) continue
        if (JSON.stringify(plainValuesOf(table, row)) === JSON.stringify(values)) await db.table(table).update(id, next)
      }
      return false
    })
    if (isStopped) return
  }
}

/** 端末の個人の行の平文を `e1.p` に書き換える（#299 の段階 4 の、端末の中の移行） */
export function sealLocalRows(db: ShoppingMemosDB, key: ValueKey, shouldStop: () => boolean = () => false): Promise<void> {
  // ほかのタブが、作り直しの後の世代に替えた
  const isRetired = async () => ((await getMeta(db, "dataGeneration")) ?? key.version) > key.version
  return sealRows(db, (groupId) => (groupId ? null : key), shouldStop, isRetired)
}

/** 暗号化を始めたグループの行に残った平文を、今のグループの鍵で `e1.g` に書き換える（#300 の切り替え） */
export async function sealGroupRows(
  db: ShoppingMemosDB,
  groups: Pick<GroupKeyView, "currentKey" | "isRotating">,
  shouldStop: () => boolean = () => false
): Promise<void> {
  await sealRows(db, (groupId) => (groupId && !groups.isRotating(groupId) ? groups.currentKey(groupId) : null), shouldStop)
}

/** 同じ行の、端末の今の値 */
async function currentRows(
  db: ShoppingMemosDB,
  rows: readonly { table: SyncPullEntity; id: string }[]
): Promise<Partial<ServerChanges>> {
  const current: Partial<ServerChanges> = {}
  for (const table of ROW_TABLES) {
    const ids = rows.filter((row) => row.table === table).map((row) => row.id)
    current[table] = (await db.table<ServerRow>(table).bulkGet(ids)).filter((row) => row !== undefined)
  }
  return current
}
