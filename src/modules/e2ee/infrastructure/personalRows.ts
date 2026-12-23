import { and, asc, eq, gt, inArray, isNull, sql, type SQL } from "drizzle-orm"
import type { AnyPgColumn } from "drizzle-orm/pg-core"
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js"
import type * as schema from "@/infrastructure/db/drizzle/schema"
import { items, listItems, shoppingLists, tags } from "@/infrastructure/db/drizzle/schema"
import { scopeCondition, type DbTransaction } from "@/infrastructure/db/ownership"
import { isPersonalEnvelope } from "@/shared/schemas/e2ee"
import { E2EE_COLUMNS, type E2eeTable } from "../domain/encryptedColumns"
import type { PlaintextRow, ReencryptedRow } from "../domain/repositories/KeySetRepository"

/**
 * 利用者の「個人の行」の、暗号化する列の読み書き（#299。design-migration.md の「移行の対象」）
 *
 * - 個人の行: items・tags・shopping_lists は user_id が本人で group_id が NULL の行。list_items は、自分の行の
 *   user_id・group_id ではなく、親のリストが本人の個人のリストの行（sync.pull と同じ判定）
 * - 平文: 値が個人の鍵の `e1.p` の形でないもの。`e1.` で始まるだけの昔の名前も平文とみなす（端末が解けない値を残さない）
 * - 値は `s1.` を解かないと分からないので、読んでからアプリで判定する
 */

type Reader = Pick<PostgresJsDatabase<typeof schema>, "select">

const TABLES = { items, tags, shopping_lists: shoppingLists, list_items: listItems } as const
/** 行をロックする順（リスト → タグ → 商品 → リストの商品。sync.push・グループの削除と同じ） */
const TABLE_ORDER = ["shopping_lists", "tags", "items", "list_items"] as const satisfies readonly E2eeTable[]
/** 1 回に読む行の数 */
const SCAN_BATCH = 500

/** updated_at をマイクロ秒まで比べるための文字列（JS の Date にするとミリ秒に丸まる） */
const updatedAtText = (table: E2eeTable) => sql<string>`to_char(${TABLES[table].updatedAt}, 'YYYY-MM-DD HH24:MI:SS.US')`

/** 本人の個人の行の条件（論理削除された行も含む） */
function personalCondition(executor: Reader, table: E2eeTable, userId: string): SQL {
  const scope = { userId, groupId: null }
  if (table !== "list_items") return scopeCondition(TABLES[table], scope)
  return inArray(
    listItems.listId,
    executor.select({ id: shoppingLists.id }).from(shoppingLists).where(scopeCondition(shoppingLists, scope))
  )
}

type ValueRow = { id: string; updatedAt: string } & Record<string, string | null>

/** 行の ID・updated_at と、暗号化する列（復号した値） */
function valueColumns(table: E2eeTable) {
  const source = TABLES[table] as unknown as Record<string, AnyPgColumn>
  return {
    id: TABLES[table].id,
    updatedAt: updatedAtText(table),
    ...Object.fromEntries(E2EE_COLUMNS[table].map((column) => [column, source[column]])),
  }
}

const isPlaintext = (value: string | null | undefined): value is string => typeof value === "string" && !isPersonalEnvelope(value)

export async function findPlaintextRows(executor: Reader, userId: string, limit: number): Promise<PlaintextRow[]> {
  const found: PlaintextRow[] = []
  for (const table of TABLE_ORDER) {
    const source = TABLES[table]
    let cursor = ""
    for (;;) {
      const rows = (await executor
        .select(valueColumns(table))
        .from(source)
        .where(and(personalCondition(executor, table, userId), gt(source.id, cursor)))
        .orderBy(asc(source.id))
        .limit(SCAN_BATCH)) as unknown as ValueRow[]
      for (const row of rows) {
        const plain = E2EE_COLUMNS[table].filter((column) => isPlaintext(row[column]))
        if (plain.length === 0) continue
        const values = Object.fromEntries(plain.map((column) => [column, row[column] as string]))
        found.push({ table, id: row.id, updatedAt: row.updatedAt, values })
        if (found.length >= limit) return found
      }
      if (rows.length < SCAN_BATCH) break
      cursor = rows[rows.length - 1].id
    }
  }
  return found
}

/** 書き換える行をロックして読む（リストの商品は、親のリストを先に取る） */
async function lockPersonalRows(tx: DbTransaction, table: E2eeTable, userId: string, ids: string[]): Promise<ValueRow[]> {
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
  for (const table of TABLE_ORDER) {
    const targets = rows.filter((row) => row.table === table)
    if (targets.length === 0) continue
    const locked = await lockPersonalRows(tx, table, userId, targets.map((row) => row.id))
    const current = new Map(locked.map((row) => [row.id, row]))
    for (const { id, baseUpdatedAt, values } of targets) {
      const row = current.get(id)
      const columns = E2EE_COLUMNS[table].filter((column) => values[column] !== undefined)
      if (!row || row.updatedAt !== baseUpdatedAt || columns.length === 0) continue
      if (!columns.every((column) => isPlaintext(row[column]))) continue
      await tx
        .update(TABLES[table])
        .set({ ...Object.fromEntries(columns.map((column) => [column, values[column]])), updatedAt: sql`now()` })
        .where(eq(TABLES[table].id, id))
      // 同じ行が 2 回入っていても、書くのは 1 回だけ
      current.delete(id)
      updated++
    }
  }
  return updated
}

/** 本人の個人の行を物理的に消す（item_tags とリストの商品は、親の削除で消える）。グループの行は消さない */
export async function deletePersonalRows(tx: DbTransaction, userId: string): Promise<void> {
  for (const table of [shoppingLists, tags, items]) {
    await tx.delete(table).where(scopeCondition(table, { userId, groupId: null }))
  }
}
