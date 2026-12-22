import { openRecord, sealRecord, UNREADABLE_TEXT } from "@/modules/e2ee/application/client/recordCipher"
import type { ValueKey } from "@/modules/e2ee/domain/crypto"
import type { E2eeTable } from "@/modules/e2ee/domain/encryptedColumns"

/** ゲストのデータの取り込み（sync.merge）での、個人の値の暗号化と復号（#299 の段階 3） */

type Row = { id: string }

export interface MergePayload {
  items: Row[]
  tags: Row[]
  lists: Row[]
  listItems: Row[]
  history: Array<Row & { listId: string }>
}

/** 送る前に、名前・メモ・購入場所を暗号化する。ゲストの DB に残すデータには使わない（そちらは平文のまま） */
export async function sealMergePayload<P extends MergePayload>(key: ValueKey, payload: P): Promise<P> {
  const seal = <T extends object>(table: E2eeTable, rows: T[], rowIdOf: (row: T) => string): Promise<T[]> =>
    Promise.all(
      rows.map(async (row) => (await sealRecord(key, table, rowIdOf(row), row as Record<string, unknown>)) as T)
    )
  const id = (row: Row) => row.id
  const [items, tags, lists, listItems, history] = await Promise.all([
    seal("items", payload.items, id),
    seal("tags", payload.tags, id),
    seal("shopping_lists", payload.lists, id),
    seal("list_items", payload.listItems, id),
    // 履歴の購入場所は、リストの行の列に入る
    seal("shopping_lists", payload.history, (row) => row.listId),
  ])
  return { ...payload, items, tags, lists, listItems, history }
}

/** 自分の個人のタグの名前を解く（ゲストのタグと名前で突き合わせるため）。読めないタグは突き合わせない */
export async function openOwnTags<T extends { id: string; name: string }>(
  key: ValueKey,
  tags: readonly T[],
  migrated: boolean
): Promise<T[]> {
  const opened = await Promise.all(
    tags.map(async (tag) => ({ ...tag, ...(await openRecord(key, "tags", tag.id, { name: tag.name }, migrated)) }))
  )
  return opened.filter((tag) => tag.name !== UNREADABLE_TEXT)
}
