import { is, sql, type SQL } from "drizzle-orm"
import { customType, PgCustomColumn, type PgColumn } from "drizzle-orm/pg-core"
import { decryptField, encryptField, fieldAad, isEnvelope } from "@/infrastructure/crypto/fieldCipher"
import { currentFieldKeyring } from "@/infrastructure/crypto/keyring"

/**
 * 暗号化する列の型（#297 の design D1〜D4）
 *
 * `encryptedText(<SQL のテーブル名>, <SQL の列名>)` で列を作る。DB の型は text のまま。
 * - 書き込み: いつも暗号化する（段階 4。暗号文の形をした入力も、そのまま書かずに暗号化する）
 * - 読み出し: 暗号文は復号して返す。暗号文の形でない値（平文・知らない方式）と、暗号文の形なのに復号できない値は
 *   EncryptedValueError（値は返さない。段階 4 で、移行の間の平文の受け付けをやめた）。
 *   #306 の認証の記録の列だけは、移行の間 `acceptPlaintext` を付けて、平文をそのまま返す
 * - 鍵の設定が正しくなければ、読み書きの前に例外にする（平文で書いて続けない）
 *
 * この列を WHERE・ORDER BY・JOIN の条件や生の sql の中で使わない（暗号文は毎回違うので一致しない。
 * src/infrastructure/db/__tests__/encryptedColumns.test.ts で確かめる）
 */

/** 暗号化した列の値を読めない。値は持たず、列の名前だけを持つ */
export class EncryptedValueError extends Error {
  constructor(readonly column: string) {
    super(`暗号化した列の値を読めません: ${column}`)
    this.name = "EncryptedValueError"
  }
}

const LOG_INTERVAL_MS = 60_000
const lastLoggedAt = new Map<string, number>()

/** 同じ列のログは 1 分に 1 回にまとめる。列の名前だけを出し、値は出さない */
function logDecryptFailure(column: string) {
  const now = Date.now()
  const last = lastLoggedAt.get(column)
  if (last !== undefined && now - last < LOG_INTERVAL_MS) return
  lastLoggedAt.set(column, now)
  console.error(`[encryptedText] 暗号化した列の値を読めません（平文か、復号できない値）: ${column}`)
}

export interface EncryptedColumnInfo {
  table: string
  column: string
}

const ENCRYPTED_MARK = Symbol.for("shopping-memos.encryptedText")

type EncryptedFieldConfig = EncryptedColumnInfo & { [ENCRYPTED_MARK]: true }

/** 書くときの値（いつも暗号化する） */
export function encodeEncryptedValue(value: string, info: EncryptedColumnInfo): string {
  return encryptField(value, fieldAad(info.table, info.column), currentFieldKeyring())
}

export interface EncryptedReadOptions {
  /** 移行の間だけ、暗号文の形でない値（平文）をそのまま返す（#306 の design D2。段階 4 で消す） */
  acceptPlaintext?: boolean
}

/**
 * 読んだ値（暗号文なら復号。平文・知らない方式・復号できない値は EncryptedValueError）。
 * acceptPlaintext なら、暗号文の形でない値だけをそのまま返す。暗号文の形で復号できない値は、このときも例外にする
 */
export function decodeEncryptedValue(
  value: string,
  info: EncryptedColumnInfo,
  { acceptPlaintext = false }: EncryptedReadOptions = {}
): string {
  const keyring = currentFieldKeyring()
  const label = `${info.table}.${info.column}`
  if (acceptPlaintext && !isEnvelope(value)) return value
  try {
    if (!isEnvelope(value)) throw new EncryptedValueError(label)
    return decryptField(value, fieldAad(info.table, info.column), keyring)
  } catch {
    logDecryptFailure(label)
    throw new EncryptedValueError(label)
  }
}

/**
 * 暗号化する列を作る。table と column は、その列の SQL のテーブル名と列名。
 * options は、平文の行が残っている移行の間だけ使う（書き込みは、いつも暗号化する）
 */
export function encryptedText(table: string, column: string, options: EncryptedReadOptions = {}) {
  const info: EncryptedColumnInfo = { table, column }
  const fieldConfig: EncryptedFieldConfig = { ...info, [ENCRYPTED_MARK]: true }
  return customType<{ data: string; driverData: string; config: EncryptedFieldConfig }>({
    dataType: () => "text",
    toDriver: (value) => encodeEncryptedValue(value, info),
    fromDriver: (value) => decodeEncryptedValue(value, info, options),
  })(column, fieldConfig)
}

/**
 * 暗号化する列を、DB の値（暗号文）のまま select する式。1 行でも復号できないと select の全体が例外になるのを避けて、
 * 値ごとに readEncryptedValue で復号するときに使う（#306 の D7）。比較・並びには使わない
 */
export function rawEncryptedValue(column: PgColumn): SQL<string | null> {
  return sql<string | null>`${column}`
}

/** rawEncryptedValue で読んだ値を、その列の読み方（acceptPlaintext を含む）で復号する。読めなければ EncryptedValueError */
export function readEncryptedValue(column: PgColumn, raw: string): string {
  if (!encryptedColumnInfo(column)) throw new Error("暗号化する列ではありません")
  return column.mapFromDriverValue(raw) as string
}

/** schema の列が暗号化する列なら、AAD に使うテーブル名と列名を返す */
export function encryptedColumnInfo(column: unknown): EncryptedColumnInfo | null {
  if (!is(column, PgCustomColumn)) return null
  // drizzle の custom の列は、customType の 2 つ目の引数を config.fieldConfig に持つ
  const fieldConfig = (column as unknown as { config: { fieldConfig?: Partial<EncryptedFieldConfig> } }).config.fieldConfig
  if (!fieldConfig?.[ENCRYPTED_MARK] || !fieldConfig.table || !fieldConfig.column) return null
  return { table: fieldConfig.table, column: fieldConfig.column }
}
