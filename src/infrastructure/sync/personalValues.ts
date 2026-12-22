import type { ShoppingMemosDB, SyncQueueItem } from "@/lib/db"
import { hasPlaintext, hideEncrypted, openRecord, sealRecord } from "@/modules/e2ee/application/client/recordCipher"
import type { ValueKey } from "@/modules/e2ee/domain/crypto"
import { E2EE_COLUMNS, UNREADABLE_TEXT, type E2eeTable } from "@/modules/e2ee/domain/encryptedColumns"
import { E2EE_WRITE_REJECTIONS, parseE1Envelope } from "@/shared/schemas/e2ee"
import type { SyncPullEntity, SyncPushEntity } from "@/shared/schemas/sync"
import { TABLE_OF, isTombstone, type ServerChanges, type ServerRow } from "./applyServerRows"

/**
 * 同期の境界での、個人の行の値の暗号化と復号（#299 の段階 3。design-migration.md「移行の進め方」）。
 * 個人の行はグループに属さない行。リストの商品だけは、自分の groupId ではなく親のリストで決める（サーバーと同じ）
 */

/** キューの entity の、暗号化した値の置き場所のテーブル（SQL の名前） */
export const E2EE_TABLE_OF: Record<SyncPushEntity, E2eeTable> = {
  item: "items",
  tag: "tags",
  list: "shopping_lists",
  listItem: "list_items",
}

const E2EE_TABLE_OF_ROWS: Record<SyncPullEntity, E2eeTable> = {
  items: "items",
  tags: "tags",
  lists: "shopping_lists",
  listItems: "list_items",
}

export const ROW_TABLES = ["tags", "items", "lists", "listItems"] as const

/** 操作のパッチに、暗号化する列の平文があるか（個人の行かは見ない） */
export const hasPlainValues = (op: SyncQueueItem) => op.patch !== undefined && hasPlaintext(E2EE_TABLE_OF[op.entity], op.patch)

/**
 * 個人の行への操作か。端末の行 → 積んだときの印 → 作成のパッチ → キューに残った作成、の順に見る。
 * わからなければ個人とみなす（グループの行ならサーバーが断るだけで、平文は漏れない）
 */
export async function isPersonalOperation(db: ShoppingMemosDB, op: SyncQueueItem): Promise<boolean> {
  let entityId: unknown = op.entityId
  let row: { groupId?: string } | undefined
  if (op.entity === "listItem") {
    entityId = (await db.listItems.get(op.entityId))?.listId ?? op.patch?.listId
    row = typeof entityId === "string" ? await db.lists.get(entityId) : undefined
  } else {
    row = await db.table<{ groupId?: string }>(TABLE_OF[op.entity]).get(op.entityId)
  }
  if (row) return !row.groupId
  if (op.groupScoped) return false
  if (typeof entityId !== "string") return true
  const queued = await db.syncQueue.where("entityId").equals(entityId).toArray()
  return !queued.some((q) => q.groupScoped || (q.type === "create" && Boolean(q.patch?.groupId)))
}

/** 送る前に暗号化しなければならない操作か（個人の行の平文がある） */
export async function needsSealing(db: ShoppingMemosDB, op: SyncQueueItem): Promise<boolean> {
  return hasPlainValues(op) && (await isPersonalOperation(db, op))
}

/**
 * 前の世代の鍵で暗号化した値がある、これから送る操作か。作り直しに気づく前のほかのタブが積んだもので、
 * そのままではサーバーに断られる
 */
export function hasOutdatedValues(op: SyncQueueItem, key: ValueKey): boolean {
  if (op.status === "failed" && !op.lastError?.endsWith(E2EE_WRITE_REJECTIONS.keyOutdated)) return false
  return E2EE_COLUMNS[E2EE_TABLE_OF[op.entity]].some((column) => {
    const value = op.patch?.[column]
    return typeof value === "string" && (parseE1Envelope(value)?.version ?? key.version) < key.version
  })
}

/**
 * 前の世代の値を、端末の行の今の値（平文）に置き換えて積み直す。サーバーは断った操作を ID で覚えているので、ID も替える。
 * 端末に行がないか、読めない値なら、送れない変更（failed）として残す
 */
async function requeueOutdated(db: ShoppingMemosDB, key: ValueKey): Promise<void> {
  await db.transaction("rw", [db.syncQueue, db.tags, db.items, db.lists, db.listItems], async () => {
    for (const op of await db.syncQueue.filter((candidate) => hasOutdatedValues(candidate, key)).toArray()) {
      const row = await db.table<Record<string, unknown>>(TABLE_OF[op.entity]).get(op.entityId)
      const patch = { ...op.patch }
      let readable = row !== undefined
      for (const column of E2EE_COLUMNS[E2EE_TABLE_OF[op.entity]]) {
        if (typeof patch[column] !== "string") continue
        const value = row?.[column]
        if (value === UNREADABLE_TEXT) readable = false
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

/** サーバーの行のうち、個人の行を見分ける。親のリストがまだ届いていない商品は、自分の groupId で決める */
async function personalRowsOf(db: ShoppingMemosDB, changes: Partial<ServerChanges>): Promise<Set<ServerRow>> {
  const lists = new Map((changes.lists ?? []).map((list) => [String(list.id), list]))
  const personal = new Set<ServerRow>()
  for (const table of ROW_TABLES) {
    for (const row of changes[table] ?? []) {
      let scope: ServerRow = row
      if (table === "listItems") {
        const listId = String(row.listId)
        scope = lists.get(listId) ?? ((await db.lists.get(listId)) as ServerRow | undefined) ?? row
      }
      if (!groupIdOf(scope)) personal.add(row)
    }
  }
  return personal
}

/** サーバーの行に、個人の行の平文があるか（消えた行は見ない） */
export async function hasPersonalPlaintext(db: ShoppingMemosDB, changes: Partial<ServerChanges>): Promise<boolean> {
  const personal = await personalRowsOf(db, changes)
  return ROW_TABLES.some((table) =>
    (changes[table] ?? []).some(
      (row) => personal.has(row) && !isTombstone(row) && hasPlaintext(E2EE_TABLE_OF_ROWS[table], row)
    )
  )
}

/**
 * サーバーの行の `e1.` を解く（端末の DB に入れる前に、トランザクションの外で呼ぶ）。解けない値は「（読めない値）」。
 * migrated なら、個人の行の平文も「（読めない値）」にする。
 * グループの行の `e1.` は解かない（個人の行に groupId を付けて返されると、解いた値を平文で送り返してしまうため）
 */
export async function openServerChanges<T extends Partial<ServerChanges>>(
  db: ShoppingMemosDB,
  key: ValueKey,
  changes: T,
  migrated: boolean
): Promise<T> {
  const personal = await personalRowsOf(db, changes)
  const opened: Partial<ServerChanges> = {}
  for (const table of ROW_TABLES) {
    const rows = changes[table]
    if (!rows) continue
    opened[table] = await Promise.all(
      rows.map((row) => {
        if (isTombstone(row)) return row
        const name = E2EE_TABLE_OF_ROWS[table]
        return personal.has(row) ? openRecord(key, name, String(row.id), row, migrated) : hideEncrypted(name, row)
      })
    )
  }
  return opened as T
}
