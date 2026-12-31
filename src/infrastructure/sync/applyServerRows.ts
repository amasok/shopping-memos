import type { ListItem, ShoppingItem, ShoppingList, ShoppingMemosDB, Tag } from "@/lib/db"
import type { SyncPullEntity, SyncPushEntity } from "@/shared/schemas/sync"

/**
 * サーバーの行（sync.pull の changes・sync.push の serverRow）をユーザー DB に反映する（#62 O6）
 * - 未送信（pending / inflight / waitingForKey）の操作があるエンティティは上書きしない（push が先、pull が後）
 * - tombstone（deletedAt あり）はローカルから消す。削除済みのリストは、その下のリストのアイテムもまとめて消す
 * - 重複して届いた行（60 秒のさかのぼり）は、同じ行を put するだけなので冪等
 */

export type ServerRow = Record<string, unknown>
export type ServerChanges = Record<SyncPullEntity, ServerRow[]>

export const TABLE_OF: Record<SyncPushEntity, SyncPullEntity> = {
  tag: "tags",
  item: "items",
  list: "lists",
  listItem: "listItems",
}

/** 端末の行の型（Dexie のテーブルごと） */
interface LocalRows {
  tags: Tag
  items: ShoppingItem
  lists: ShoppingList
  listItems: ListItem
}

/** 端末の行のすべての列と、その種類（日時は Date に直す）。型に列を足して、ここに書き忘れるとコンパイルエラーになる */
type FieldKinds<Row> = { readonly [K in keyof Row]-?: NonNullable<Row[K]> extends Date ? "date" : "value" }

const FIELDS: { readonly [T in SyncPullEntity]: FieldKinds<LocalRows[T]> } = {
  tags: { id: "value", name: "value", groupId: "value", createdAt: "date", updatedAt: "date" },
  items: {
    id: "value",
    name: "value",
    quantity: "value",
    memo: "value",
    tagIds: "value",
    groupId: "value",
    purchasedAt: "date",
    createdAt: "date",
    updatedAt: "date",
  },
  lists: {
    id: "value",
    name: "value",
    status: "value",
    groupId: "value",
    createdAt: "date",
    completedAt: "date",
    purchasedAt: "date",
    location: "value",
    updatedAt: "date",
  },
  listItems: {
    id: "value",
    listId: "value",
    name: "value",
    quantity: "value",
    memo: "value",
    tagIds: "value",
    groupId: "value",
    checked: "value",
    createdAt: "date",
    updatedAt: "date",
  },
}

function toDate(value: unknown): Date | undefined {
  if (value instanceof Date) return value
  if (typeof value === "string" || typeof value === "number") {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? undefined : date
  }
  return undefined
}

/** サーバーの行をローカルの形にする（null は undefined に、日時は Date に。userId などローカルにない列は捨てる） */
export function toLocalRow(table: SyncPullEntity, row: ServerRow): ServerRow {
  const local: ServerRow = {}
  for (const [field, kind] of Object.entries(FIELDS[table])) {
    const value = row[field]
    if (value === null || value === undefined) continue
    local[field] = kind === "date" ? toDate(value) : value
  }
  if (table === "items" || table === "listItems") local.tagIds ??= []
  return local
}

export const isTombstone = (row: ServerRow): boolean => row.deletedAt !== null && row.deletedAt !== undefined

/** 未送信に数えるキューの状態。鍵を待つ操作（#300）も、端末の行を上書きから守る */
export const UNSENT_STATUSES = ["pending", "inflight", "waitingForKey"] as const

/** 未送信の操作があるエンティティ（"<entity>:<id>"） */
async function unsentKeys(database: ShoppingMemosDB): Promise<Set<string>> {
  const ops = await database.syncQueue.where("status").anyOf(UNSENT_STATUSES).toArray()
  return new Set(ops.map((op) => `${TABLE_OF[op.entity]}:${op.entityId}`))
}

/**
 * 反映する。呼び出し元のトランザクションの中でも外でも使える（外なら、ここで 1 つのトランザクションにする）。
 * 戻り値は反映した行の数（未送信の操作があって飛ばした行は数えない）
 */
export async function applyServerChanges(database: ShoppingMemosDB, changes: Partial<ServerChanges>): Promise<number> {
  const tables = [database.tags, database.items, database.lists, database.listItems, database.syncQueue]
  return database.transaction("rw", tables, async () => {
    const unsent = await unsentKeys(database)
    let applied = 0
    for (const table of ["tags", "items", "lists", "listItems"] as const) {
      const rows = (changes[table] ?? []).filter((row) => !unsent.has(`${table}:${String(row.id)}`))
      const deleted = rows.filter(isTombstone).map((row) => String(row.id))
      const alive = rows.filter((row) => !isTombstone(row)).map((row) => toLocalRow(table, row))
      if (alive.length > 0) await database.table(table).bulkPut(alive)
      if (deleted.length > 0) {
        await database.table(table).bulkDelete(deleted)
        if (table === "lists") await database.listItems.where("listId").anyOf(deleted).delete()
      }
      applied += rows.length
    }
    return applied
  })
}

/**
 * 抜けたグループのローカルデータを消す（未送信の操作は syncQueue に残す）。
 * リストの商品は、読めるかどうかが親のリストで決まる（sync.pull と同じ）。groupId がリストとずれた行（#89）があるので、
 * 消すリストの商品は groupId によらず消し、残るリストの商品は残す
 */
export async function removeGroupData(database: ShoppingMemosDB, groupIds: string[]): Promise<void> {
  if (groupIds.length === 0) return
  const { tags, items, lists, listItems } = database
  await database.transaction("rw", [tags, items, lists, listItems], async () => {
    const listIds = await lists.where("groupId").anyOf(groupIds).primaryKeys()
    await listItems.where("listId").anyOf(listIds).delete()
    for (const table of [tags, items, lists]) await table.where("groupId").anyOf(groupIds).delete()
    // 親のリストが端末にない行は、groupId で判定する
    const keptListIds = new Set(await lists.toCollection().primaryKeys())
    await listItems.where("groupId").anyOf(groupIds).filter((entry) => !keptListIds.has(entry.listId)).delete()
  })
}
