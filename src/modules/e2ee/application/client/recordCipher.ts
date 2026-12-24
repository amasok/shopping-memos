import { E1_PREFIX, parseE1Envelope } from "@/shared/schemas/e2ee"
import { encryptValue, type GroupValueKey, type ValueKey } from "../../domain/crypto"
import { E2EE_COLUMNS, UNREADABLE_TEXT, type E2eeCell, type E2eeTable } from "../../domain/encryptedColumns"
import { readableText } from "./readableText"

export { UNREADABLE_TEXT }

/** 行（またはパッチ）の、暗号化する列の暗号化と復号（#299 の段階 3。同期の境界で使う） */

/**
 * 暗号化した値（`e1.p`・`e1.g`）の形でないもの。もうないグループの行は `e1.g` のまま個人の行になるので、平文と数えない
 * （数えると、暗号文を平文として包み直し、元の値が読めなくなる。#300）
 */
const isPlaintext = (value: unknown): value is string => typeof value === "string" && parseE1Envelope(value) === null

const cellOf = (table: E2eeTable, column: string, rowId: string) => ({ table, column, rowId }) as E2eeCell

/** 暗号化する列に平文が入っているか */
export function hasPlaintext(table: E2eeTable, values: Record<string, unknown>): boolean {
  return E2EE_COLUMNS[table].some((column) => isPlaintext(values[column]))
}

/** 暗号化する列の平文を `e1.` にする。値のない列・もう `e1.` の列・ほかの列はそのまま */
export async function sealRecord<T extends Record<string, unknown>>(
  key: ValueKey | GroupValueKey,
  table: E2eeTable,
  rowId: string,
  values: T
): Promise<T> {
  const sealed: Record<string, unknown> = { ...values }
  for (const column of E2EE_COLUMNS[table]) {
    const value = values[column]
    if (isPlaintext(value)) sealed[column] = await encryptValue(key, cellOf(table, column, rowId), value)
  }
  return sealed as T
}

/** 暗号化する列の `e1.` を、解かずに「（読めない値）」にする（`e1.` が来ないはずのグループの行） */
export function hideEncrypted<T extends Record<string, unknown>>(table: E2eeTable, values: T): T {
  const hidden: Record<string, unknown> = { ...values }
  for (const column of E2EE_COLUMNS[table]) {
    const value = values[column]
    if (typeof value === "string" && value.startsWith(E1_PREFIX)) hidden[column] = UNREADABLE_TEXT
  }
  return hidden as T
}

/**
 * 暗号化する列の `e1.` を解く。解けない値は「（読めない値）」にする。
 * rejectPlaintext なら平文も「（読めない値）」にする（移行済みの利用者の個人の行に、平文は来ないはずのため）
 */
export async function openRecord<T extends Record<string, unknown>>(
  key: ValueKey | GroupValueKey,
  table: E2eeTable,
  rowId: string,
  values: T,
  rejectPlaintext: boolean
): Promise<T> {
  const opened: Record<string, unknown> = { ...values }
  for (const column of E2EE_COLUMNS[table]) {
    const value = values[column]
    if (typeof value !== "string") continue
    opened[column] =
      rejectPlaintext && isPlaintext(value) ? UNREADABLE_TEXT : await readableText(value, cellOf(table, column, rowId), key)
  }
  return opened as T
}
