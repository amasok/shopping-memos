import { and, asc, eq, gt, sql, type SQL } from "drizzle-orm"
import type { AnyPgColumn } from "drizzle-orm/pg-core"
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js"
import type * as schema from "@/infrastructure/db/drizzle/schema"
import { groups, items, listItems, shoppingLists, tags } from "@/infrastructure/db/drizzle/schema"
import type { DbTransaction } from "@/infrastructure/db/ownership"
import { E2EE_COLUMNS, type E2eeTable } from "../domain/encryptedColumns"

/**
 * 端末が暗号化する列の、平文の行の読み出しと書き換え（個人の行は personalRows、グループの行は groupRows）。
 * 値は `s1.` を解かないと分からないので、平文かどうかは、読んでからアプリで判定する
 */

export type Reader = Pick<PostgresJsDatabase<typeof schema>, "select">

export const TABLES = { items, tags, shopping_lists: shoppingLists, list_items: listItems, groups } as const

/** 値が平文か（個人とグループで、平文とみなすものが違う） */
export type IsPlaintext = (value: string) => boolean

/** 1 回に読む行の数 */
const SCAN_BATCH = 500

/** updated_at をマイクロ秒まで比べるための文字列（JS の Date にするとミリ秒に丸まる） */
const updatedAtText = (table: E2eeTable) => sql<string>`to_char(${TABLES[table].updatedAt}, 'YYYY-MM-DD HH24:MI:SS.US')`

/** ロックして読んだ行 */
export type ValueRow = { id: string; updatedAt: string } & Record<string, string | null>

/** 行の ID・updated_at と、暗号化する列（復号した値） */
export function valueColumns(table: E2eeTable) {
  const source = TABLES[table] as unknown as Record<string, AnyPgColumn>
  return {
    id: TABLES[table].id,
    updatedAt: updatedAtText(table),
    ...Object.fromEntries(E2EE_COLUMNS[table].map((column) => [column, source[column]])),
  }
}

/** 平文の列。values には平文の列だけを入れる */
export interface PlaintextValues {
  id: string
  updatedAt: string
  values: Record<string, string>
}

/** condition に合う行を、ID の順に少しずつ全部読む。lock なら、読んだ行を FOR UPDATE で取る（トランザクションの中で使う） */
export async function* scanRows(
  executor: Reader,
  table: E2eeTable,
  condition: SQL,
  { lock = false }: { lock?: boolean } = {}
): AsyncGenerator<ValueRow[]> {
  const source = TABLES[table]
  let cursor = ""
  for (;;) {
    const query = executor
      .select(valueColumns(table))
      .from(source)
      .where(and(condition, gt(source.id, cursor)))
      .orderBy(asc(source.id))
      .limit(SCAN_BATCH)
    const rows = (await (lock ? query.for("update", { of: source }) : query)) as unknown as ValueRow[]
    yield rows
    if (rows.length < SCAN_BATCH) return
    cursor = rows[rows.length - 1].id
  }
}

/** condition に合う行のうち、平文の値が残っているものを limit 件まで読む */
export async function scanPlaintext(
  executor: Reader,
  table: E2eeTable,
  condition: SQL,
  isPlaintext: IsPlaintext,
  limit: number
): Promise<PlaintextValues[]> {
  const found: PlaintextValues[] = []
  const columns: readonly string[] = E2EE_COLUMNS[table]
  for await (const rows of scanRows(executor, table, condition)) {
    for (const row of rows) {
      const plain = columns.flatMap((column) => {
        const value = row[column]
        return typeof value === "string" && isPlaintext(value) ? [[column, value] as const] : []
      })
      if (plain.length === 0) continue
      found.push({ id: row.id, updatedAt: row.updatedAt, values: Object.fromEntries(plain) })
      if (found.length >= limit) return found
    }
  }
  return found
}

/**
 * ロックして読んだ行のうち、updated_at が baseUpdatedAt と同じで、送られた列の今の値がどれも平文の行だけを書き換え、
 * 書いた件数を返す。field_modified_at は変えず（LWW を動かさない）、updated_at を進める
 */
export async function writeReencrypted(
  tx: DbTransaction,
  table: E2eeTable,
  locked: readonly ValueRow[],
  targets: readonly { id: string; baseUpdatedAt: string; values: Record<string, string | undefined> }[],
  isPlaintext: IsPlaintext
): Promise<number> {
  const current = new Map(locked.map((row) => [row.id, row]))
  const names: readonly string[] = E2EE_COLUMNS[table]
  let updated = 0
  for (const { id, baseUpdatedAt, values } of targets) {
    const row = current.get(id)
    const columns = names.filter((column) => values[column] !== undefined)
    if (!row || row.updatedAt !== baseUpdatedAt || columns.length === 0) continue
    const writable = columns.every((column) => {
      const value = row[column]
      return typeof value === "string" && isPlaintext(value)
    })
    if (!writable) continue
    await tx
      .update(TABLES[table])
      .set({ ...Object.fromEntries(columns.map((column) => [column, values[column]])), updatedAt: sql`now()` })
      .where(eq(TABLES[table].id, id))
    // 同じ行が 2 回入っていても、書くのは 1 回だけ
    current.delete(id)
    updated++
  }
  return updated
}
