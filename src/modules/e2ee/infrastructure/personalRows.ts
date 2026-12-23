import { and, asc, eq, inArray, isNull, type SQL } from "drizzle-orm"
import { items, listItems, shoppingLists, tags } from "@/infrastructure/db/drizzle/schema"
import { scopeCondition, type DbTransaction } from "@/infrastructure/db/ownership"
import { parseE1Envelope } from "@/shared/schemas/e2ee"
import { E2EE_ROW_TABLES, type E2eeRowTable } from "../domain/encryptedColumns"
import type { PlaintextRow, ReencryptedRow } from "../domain/repositories/KeySetRepository"
import { TABLES, scanPlaintext, valueColumns, writeReencrypted, type Reader, type ValueRow } from "./encryptedRows"

/**
 * 利用者の「個人の行」の、暗号化する列の読み書き（#299。design-migration.md の「移行の対象」）
 *
 * - 個人の行: items・tags・shopping_lists は user_id が本人で group_id が NULL の行。list_items は、自分の行の
 *   user_id・group_id ではなく、親のリストが本人の個人のリストの行（sync.pull と同じ判定）
 * - 平文: 値が `e1.p` か `e1.g` の形でないもの。`e1.` で始まるだけの昔の名前も平文とみなす（端末が解けない値を残さない）。
 *   `e1.g` は、消えたグループの行の値（#300。design.md の D7）。同期では個人の行に書けないので、ほかには現れない。
 *   持ち主が鍵を持ち、次に書き換えた列から `e1.p` になるので、移行の対象にしない
 */

/** 本人の個人の行の条件（論理削除された行も含む） */
function personalCondition(executor: Reader, table: E2eeRowTable, userId: string): SQL {
  const scope = { userId, groupId: null }
  if (table !== "list_items") return scopeCondition(TABLES[table], scope)
  return inArray(
    listItems.listId,
    executor.select({ id: shoppingLists.id }).from(shoppingLists).where(scopeCondition(shoppingLists, scope))
  )
}

const isPlaintext = (value: string) => parseE1Envelope(value) === null

export async function findPlaintextRows(executor: Reader, userId: string, limit: number): Promise<PlaintextRow[]> {
  const found: PlaintextRow[] = []
  for (const table of E2EE_ROW_TABLES) {
    const condition = personalCondition(executor, table, userId)
    const rows = await scanPlaintext(executor, table, condition, isPlaintext, limit - found.length)
    found.push(...rows.map((row) => ({ table, ...row })))
    if (found.length >= limit) return found
  }
  return found
}

/** 書き換える行をロックして読む（リストの商品は、親のリストを先に取る） */
async function lockPersonalRows(tx: DbTransaction, table: E2eeRowTable, userId: string, ids: string[]): Promise<ValueRow[]> {
  if (table === "list_items") {
    const parents = tx.select({ id: listItems.listId }).from(listItems).where(inArray(listItems.id, ids))
    await tx
      .select({ id: shoppingLists.id })
      .from(shoppingLists)
      .where(and(eq(shoppingLists.userId, userId), isNull(shoppingLists.groupId), inArray(shoppingLists.id, parents)))
      .orderBy(asc(shoppingLists.id))
      .for("share")
  }
  const source = TABLES[table]
  return (await tx
    .select(valueColumns(table))
    .from(source)
    .where(and(personalCondition(tx, table, userId), inArray(source.id, ids)))
    .orderBy(asc(source.id))
    .for("update", { of: source })) as unknown as ValueRow[]
}

export async function reencryptPersonalRows(
  tx: DbTransaction,
  userId: string,
  rows: readonly ReencryptedRow[]
): Promise<number> {
  let updated = 0
  for (const table of E2EE_ROW_TABLES) {
    const targets = rows.filter((row) => row.table === table)
    if (targets.length === 0) continue
    const locked = await lockPersonalRows(tx, table, userId, targets.map((row) => row.id))
    updated += await writeReencrypted(tx, table, locked, targets, isPlaintext)
  }
  return updated
}

/** 本人の個人の行を物理的に消す（item_tags とリストの商品は、親の削除で消える）。グループの行は消さない */
export async function deletePersonalRows(tx: DbTransaction, userId: string): Promise<void> {
  for (const table of [shoppingLists, tags, items]) {
    await tx.delete(table).where(scopeCondition(table, { userId, groupId: null }))
  }
}
