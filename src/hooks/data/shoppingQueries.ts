import { entryGroups, openRows, type LocalReader } from "@/infrastructure/local/rowCipher"
import type { ListItem, ShoppingList } from "@/lib/db"

/**
 * 端末の DB（ゲスト DB・ユーザー DB）から買い物の一覧を読む（#62 O8。openspec の shopping「端末の DB の買い物の一覧」）
 *
 * 並びは、ゲストもローカルファーストもサーバーと同じにする（62-o8b）
 * - リストとリストの商品: 作成日時の古い順
 * - 履歴: 購入日時の新しい順
 *
 * ユーザー DB の個人の行の `e1.` は、DB を読み終えてから解く（#299）
 */

/** 購入履歴（purchasedAtが入っているリスト）にlistItemsを付与した型 */
export interface PurchaseHistoryWithItems extends ShoppingList {
  listItems: ListItem[]
}

export interface ListQueryOptions {
  groupId: string | undefined
  status?: "in_progress" | "completed"
  includeCompleted?: boolean
  /** true なら groupId で絞らない */
  includeAllGroups?: boolean
}

/**
 * 日時をミリ秒にする。型は Date だが、古い端末のデータや E2E の seed では ISO 文字列のまま入っていることがあるので、
 * new Date で包んで両方を扱う（入っていなければ 0）
 */
const toMillis = (value: Date | string | undefined) => (value === undefined ? 0 : new Date(value).getTime())

const byCreatedAt = <T extends { createdAt: Date }>(a: T, b: T) => toMillis(a.createdAt) - toMillis(b.createdAt)

export async function queryLists(reader: LocalReader, options: ListQueryOptions): Promise<ShoppingList[]> {
  const { groupId, status, includeCompleted = false, includeAllGroups = false } = options
  const lists = await reader.db.lists
    .filter((list) => {
      if (!includeAllGroups && list.groupId !== groupId) return false
      if (status && list.status !== status) return false
      if (!includeCompleted && list.status === "completed") return false
      return true
    })
    .toArray()
  return openRows(reader, "lists", lists.sort(byCreatedAt))
}

/** リスト 1 件。なければ null */
export async function queryList(reader: LocalReader, listId: string): Promise<ShoppingList | null> {
  const list = await reader.db.lists.get(listId)
  return list ? (await openRows(reader, "lists", [list]))[0] : null
}

export async function queryListItems(reader: LocalReader, listIds: string[]): Promise<ListItem[]> {
  if (listIds.length === 0) return []
  const items = await reader.db.listItems.where("listId").anyOf(listIds).toArray()
  const groupOf = await entryGroups(reader.db, items)
  return openRows(reader, "listItems", items.sort(byCreatedAt), groupOf)
}

export async function queryHistory(
  reader: LocalReader,
  options: { groupId: string | undefined; limit?: number; offset?: number }
): Promise<PurchaseHistoryWithItems[]> {
  const lists = await reader.db.lists.filter((list) => list.groupId === options.groupId && !!list.purchasedAt).toArray()
  lists.sort((a, b) => toMillis(b.purchasedAt) - toMillis(a.purchasedAt))
  let page = lists
  if (options.offset) page = page.slice(options.offset)
  if (options.limit) page = page.slice(0, options.limit)
  const entries = await queryListItems(
    reader,
    page.map((list) => list.id)
  )
  return (await openRows(reader, "lists", page)).map((list) => ({
    ...list,
    listItems: entries.filter((entry) => entry.listId === list.id),
  }))
}
