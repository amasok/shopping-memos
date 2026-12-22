import { openRows, personalEntryCheck, type LocalReader } from "@/infrastructure/local/rowCipher"
import type { ListItem, ShoppingItem, ShoppingMemosDB, Tag } from "@/lib/db"
import { excludeItemsInActiveLists } from "@/modules/shopping/domain/services/activeListExclusion"

/**
 * 端末の DB（ゲスト DB・ユーザー DB）からカタログの一覧を読む（#62 O7。openspec の catalog「商品の一覧の絞り込み」「タグの一覧」）
 *
 * 並びは、ゲストもローカルファーストもサーバーと同じにする（62-o7b）
 * - 商品: 作成日時の古い順
 * - タグ: 名前の文字コードの順（サーバーと同じになるのは、DB の照合順序が C のとき）
 *
 * ユーザー DB の個人の行の `e1.` は、DB を読み終えてから解く。名前での照合と並べ替えは、解いた後の値でする（#299）
 */

export interface ItemQueryOptions {
  /** 選んでいるグループ（個人なら undefined） */
  groupId: string | undefined
  tagIds?: string[]
  includePurchased?: boolean
  purchasedOnly?: boolean
  /** true なら、進行中のリストに入っている商品も除かない (#263) */
  includeInActiveLists?: boolean
}

/** 同じグループの、進行中のリストに残っている商品 */
async function entriesInActiveLists(db: ShoppingMemosDB, groupId: string | undefined): Promise<ListItem[]> {
  const activeListIds = (await db.lists.filter((l) => l.status === "in_progress" && l.groupId === groupId).toArray()).map(
    (l) => l.id
  )
  if (activeListIds.length === 0) return []
  return db.listItems.where("listId").anyOf(activeListIds).toArray()
}

export async function queryItems(reader: LocalReader, options: ItemQueryOptions): Promise<ShoppingItem[]> {
  const { db } = reader
  const { groupId, tagIds, includePurchased, purchasedOnly, includeInActiveLists } = options
  const items = await db.items
    .orderBy("createdAt")
    .filter((item) => {
      if (item.groupId !== groupId) return false
      if (purchasedOnly && !item.purchasedAt) return false
      if (!includePurchased && !purchasedOnly && item.purchasedAt) return false
      if (tagIds && tagIds.length > 0 && !tagIds.some((tagId) => item.tagIds.includes(tagId))) return false
      return true
    })
    .toArray()
  if (includeInActiveLists) return openRows(reader, "items", items)
  const entries = await entriesInActiveLists(db, groupId)
  const isPersonal = await personalEntryCheck(db, entries)
  const [openedItems, openedEntries] = await Promise.all([
    openRows(reader, "items", items),
    openRows(reader, "listItems", entries, isPersonal),
  ])
  return excludeItemsInActiveLists(
    openedItems,
    openedEntries.map((e) => e.name)
  )
}

/** 名前の文字コード（UTF-16）の順。照合順序が C の DB の ORDER BY と同じ */
const byCodeUnit = (a: Tag, b: Tag) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)

export async function queryTags(reader: LocalReader, options: { groupId: string | undefined }): Promise<Tag[]> {
  const tags = await reader.db.tags.filter((tag) => tag.groupId === options.groupId).toArray()
  return (await openRows(reader, "tags", tags)).sort(byCodeUnit)
}
