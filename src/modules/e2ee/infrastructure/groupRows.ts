import { eq, inArray, type SQL } from "drizzle-orm"
import { groups, listItems, shoppingLists } from "@/infrastructure/db/drizzle/schema"
import type { E2eeTable } from "../domain/encryptedColumns"
import { TABLES, type Reader } from "./encryptedRows"

/**
 * グループの行の条件（#300）。items・tags・shopping_lists は group_id がそのグループの行（持ち主は見ない。論理削除された行も含む）、
 * list_items は親のリストがそのグループの行、groups はグループ自身。グループの行をロックしてから使う（行が別のスコープに移らない）
 */
export function groupCondition(executor: Reader, table: E2eeTable, groupId: string): SQL {
  if (table === "groups") return eq(groups.id, groupId)
  if (table !== "list_items") return eq(TABLES[table].groupId, groupId)
  return inArray(
    listItems.listId,
    executor.select({ id: shoppingLists.id }).from(shoppingLists).where(eq(shoppingLists.groupId, groupId))
  )
}
