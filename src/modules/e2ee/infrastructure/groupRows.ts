import { and, asc, eq, inArray, or, type SQL } from "drizzle-orm"
import { groups, items, listItems, shoppingLists, syncOperations, tags } from "@/infrastructure/db/drizzle/schema"
import type { DbTransaction } from "@/infrastructure/db/ownership"
import { parseE1Envelope } from "@/shared/schemas/e2ee"
import { E2EE_ROW_TABLES, type E2eeTable } from "../domain/encryptedColumns"
import type { GroupPlaintextRow, GroupReencryptedRow } from "../domain/repositories/GroupKeyRepository"
import { TABLES, scanPlaintext, valueColumns, writeReencrypted, type Reader, type ValueRow } from "./encryptedRows"
import { deleteOperations } from "./operationLog"

/**
 * グループの行の、暗号化する列の読み書き（#300。design-migration.md の「進め方」）
 *
 * - グループの行: items・tags・shopping_lists は group_id がそのグループの行（持ち主は見ない。論理削除された行も含む）。
 *   list_items は親のリストがそのグループの行。グループの名前も対象にする
 * - 平文: 値がそのグループの鍵（前の版も含む）の `e1.g` の形でないもの
 * どれも、グループの行をロックしてから呼ぶ（行が別のスコープに移らない）
 */

const GROUP_TABLES = ["groups", ...E2EE_ROW_TABLES] as const satisfies readonly E2eeTable[]

export function groupCondition(executor: Reader, table: E2eeTable, groupId: string): SQL {
  if (table === "groups") return eq(groups.id, groupId)
  if (table !== "list_items") return eq(TABLES[table].groupId, groupId)
  return inArray(
    listItems.listId,
    executor.select({ id: shoppingLists.id }).from(shoppingLists).where(eq(shoppingLists.groupId, groupId))
  )
}

function isPlaintextFor(keyIds: ReadonlySet<string>) {
  return (value: string) => {
    const envelope = parseE1Envelope(value)
    return envelope?.scope !== "group" || !keyIds.has(envelope.keyId)
  }
}

export async function findGroupPlaintextRows(
  executor: Reader,
  groupId: string,
  keyIds: ReadonlySet<string>,
  limit: number
): Promise<GroupPlaintextRow[]> {
  const found: GroupPlaintextRow[] = []
  for (const table of GROUP_TABLES) {
    const condition = groupCondition(executor, table, groupId)
    const rows = await scanPlaintext(executor, table, condition, isPlaintextFor(keyIds), limit - found.length)
    found.push(...rows.map((row) => ({ table, ...row })))
    if (found.length >= limit) return found
  }
  return found
}

/**
 * ほかの人が書いている途中の行は、待たずに飛ばす（書かれれば updated_at が変わるので、どうせ書けない）。
 * メンバー全員の書き込みと重なるので、行を持ったまま待つと、完了の操作などとデッドロックになる
 */
export async function reencryptGroupRows(
  tx: DbTransaction,
  groupId: string,
  keyIds: ReadonlySet<string>,
  rows: readonly GroupReencryptedRow[]
): Promise<number> {
  let updated = 0
  for (const table of GROUP_TABLES) {
    const targets = rows.filter((row) => row.table === table)
    if (targets.length === 0) continue
    const source = TABLES[table]
    const locked = (await tx
      .select(valueColumns(table))
      .from(source)
      .where(and(groupCondition(tx, table, groupId), inArray(source.id, targets.map((row) => row.id))))
      .orderBy(asc(source.id))
      .for("update", { of: source, skipLocked: true })) as unknown as ValueRow[]
    updated += await writeReencrypted(tx, table, locked, targets, isPlaintextFor(keyIds))
  }
  return updated
}

/** グループの行の操作の記録を消す（平文の中身を残さない。だれの操作かは見ない） */
export async function deleteGroupOperations(tx: DbTransaction, groupId: string): Promise<void> {
  const entities = [
    ["item", tx.select({ id: items.id }).from(items).where(eq(items.groupId, groupId))],
    ["tag", tx.select({ id: tags.id }).from(tags).where(eq(tags.groupId, groupId))],
    ["list", tx.select({ id: shoppingLists.id }).from(shoppingLists).where(eq(shoppingLists.groupId, groupId))],
    [
      "listItem",
      tx.select({ id: listItems.id }).from(listItems).where(groupCondition(tx, "list_items", groupId)),
    ],
  ] as const
  await deleteOperations(
    tx,
    or(...entities.map(([entity, ids]) => and(eq(syncOperations.entity, entity), inArray(syncOperations.entityId, ids))))
  )
}
