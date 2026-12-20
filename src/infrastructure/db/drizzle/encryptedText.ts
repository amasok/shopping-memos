import { customType } from "drizzle-orm/pg-core"
import { is } from "drizzle-orm"
import { PgCustomColumn } from "drizzle-orm/pg-core"
import { decryptField, encryptField, fieldAad, isEnvelope } from "@/infrastructure/crypto/fieldCipher"
import { currentFieldKeyring } from "@/infrastructure/crypto/keyring"

/**
 * 暗号化する列の型（#297 の design D1〜D4）
 *
 * `encryptedText(<SQL のテーブル名>, <SQL の列名>)` で列を作る。DB の型は text のまま。
 * - 書き込み: `FIELD_ENCRYPTION_WRITE=on` のときだけ暗号化する。off でも、暗号文の形をした入力（isEnvelope）は
 *   暗号化する（そのまま書くと「復号できない暗号文」が残り、一覧と同期を止められるため）
 * - 読み出し（移行の間。段階 1〜3）: 暗号文は復号して返す。暗号文の形でない値は古い平文としてそのまま返す。
 *   暗号文の形なのに復号できない値は EncryptedValueError（平文として返さない）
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
  console.error(`[encryptedText] 暗号化した列の値を復号できません: ${column}`)
}

export interface EncryptedColumnInfo {
  table: string
  column: string
}

const ENCRYPTED_MARK = Symbol.for("shopping-memos.encryptedText")

type EncryptedFieldConfig = EncryptedColumnInfo & { [ENCRYPTED_MARK]: true }

/** 書くときの値（暗号化するか、平文のままか） */
export function encodeEncryptedValue(value: string, info: EncryptedColumnInfo): string {
  const keyring = currentFieldKeyring()
  if (keyring.writeEnabled || isEnvelope(value)) {
    return encryptField(value, fieldAad(info.table, info.column), keyring)
  }
  return value
}

/** 読んだ値（暗号文なら復号、暗号文の形でなければ古い平文としてそのまま） */
export function decodeEncryptedValue(value: string, info: EncryptedColumnInfo): string {
  const keyring = currentFieldKeyring()
  if (!isEnvelope(value)) return value
  const label = `${info.table}.${info.column}`
  try {
    return decryptField(value, fieldAad(info.table, info.column), keyring)
  } catch {
    logDecryptFailure(label)
    throw new EncryptedValueError(label)
  }
}

/** 暗号化する列を作る。table と column は、その列の SQL のテーブル名と列名 */
export function encryptedText(table: string, column: string) {
  const info: EncryptedColumnInfo = { table, column }
  const fieldConfig: EncryptedFieldConfig = { ...info, [ENCRYPTED_MARK]: true }
  return customType<{ data: string; driverData: string; config: EncryptedFieldConfig }>({
    dataType: () => "text",
    toDriver: (value) => encodeEncryptedValue(value, info),
    fromDriver: (value) => decodeEncryptedValue(value, info),
  })(column, fieldConfig)
}

/** schema の列が暗号化する列なら、AAD に使うテーブル名と列名を返す */
export function encryptedColumnInfo(column: unknown): EncryptedColumnInfo | null {
  if (!is(column, PgCustomColumn)) return null
  // drizzle の custom の列は、customType の 2 つ目の引数を config.fieldConfig に持つ
  const fieldConfig = (column as unknown as { config: { fieldConfig?: Partial<EncryptedFieldConfig> } }).config.fieldConfig
  if (!fieldConfig?.[ENCRYPTED_MARK] || !fieldConfig.table || !fieldConfig.column) return null
  return { table: fieldConfig.table, column: fieldConfig.column }
}
