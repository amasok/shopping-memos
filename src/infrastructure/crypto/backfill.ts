import { is, sql, type SQL } from "drizzle-orm"
import { getTableConfig, PgTable } from "drizzle-orm/pg-core"
import * as schema from "@/infrastructure/db/drizzle/schema"
import { encryptedColumnInfo } from "@/infrastructure/db/drizzle/encryptedText"
import { errorKind } from "@/infrastructure/logging/safeErrorSummary"
import { decryptField, encryptField, ENVELOPE_SQL_PATTERN, fieldAad, isEnvelope } from "./fieldCipher"
import { currentFieldKeyring, type FieldKeyring } from "./keyring"
import { emailLookupHash } from "./emailLookup"

/**
 * 既存の値の書き戻し（#297 の design D6）
 *
 * - encrypt: 暗号文の形でない（isEnvelope でない）値を、有効な版で暗号化する。FIELD_ENCRYPTION_WRITE が off なら断る
 * - email-hash: users.email_hash が NULL の行に、正規化したアドレスの HMAC を書く
 * - rekey: 有効でない版の暗号文を、有効な版で暗号化し直す
 * - status: 列ごとの件数（平文・版ごと・暗号文の形だが復号できない）と、email_hash が NULL の件数
 *
 * 読み・比べ・書きのすべてを生の SQL で行い、Drizzle の encryptedText を通さない（通すと、暗号文をもう一度
 * 暗号化するか、切り替えが off なら平文のまま書き戻すため）。値はプレースホルダで渡し、テーブル・列の名前は
 * schema から集めたものを sql.identifier で入れる（sql.raw は使わない）。
 *
 * 1 行ごとに別のトランザクション（すぐコミット）で書く。多くの行を 1 つのトランザクションで更新すると、
 * sync.push のロックの順番と逆になり、デッドロックが起きうるため。書くときは「読んだときの値のまま」を条件にし、
 * その間にユーザーが書き換えた行は上書きせずに飛ばす。updated_at・field_modified_at は変えない
 * （値の中身は変わらないので、端末に pull させない）。何回流しても結果は同じ。
 *
 * 1 回の呼び出しで書く（書いた・飛ばした）行は、全部の列を合わせて最大 limit 行。復号できない・正規化できない・
 * 重複の行は limit に数えずに読み飛ばす（それらが先頭にたまっても、後ろの行まで進むように）。
 * 失敗したら BackfillError（列の名前とエラーの種類だけを持ち、値・メッセージ・cause は持たない）
 */

export const BACKFILL_DEFAULT_LIMIT = 200
export const BACKFILL_MAX_LIMIT = 1000
/** 1 回に読む行の数（復号できない行を読み飛ばしながら進むため、書く件数とは別に区切る） */
const SCAN_BATCH = 500

export type BackfillAction = "encrypt" | "email-hash" | "rekey" | "status"

/** 書き戻しの対象の列（SQL のテーブル名・列名と、AAD） */
export interface BackfillTarget {
  table: string
  column: string
  aad: string
}

/** 書き戻しが断った（設定が足りない）。値は持たない */
export class BackfillRefusedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "BackfillRefusedError"
  }
}

/** 書き戻しの途中の失敗。列の名前とエラーの種類（名前と SQLSTATE）だけを持つ */
export class BackfillError extends Error {
  constructor(
    readonly target: string,
    readonly kind: string
  ) {
    super(`書き戻しに失敗しました: ${target} (${kind})`)
    this.name = "BackfillError"
  }
}

export interface BackfillFailures {
  /** 暗号文の形だが復号できない（鍵の版がない・タグが合わない） */
  undecryptable: number
  /** email-hash: 正規化できないアドレス */
  invalid: number
  /** email-hash: 同じ HMAC のユーザーがすでにいる（一意のインデックス。手で直す） */
  duplicate: number
}

export interface BackfillRunResult {
  action: "encrypt" | "email-hash" | "rekey"
  /** 書いた行 */
  processed: number
  /** 読んだ後に書き換えられていたので飛ばした行 */
  skipped: number
  failed: BackfillFailures
  /** 残り（encrypt: 平文の値、rekey: 有効でない版の値、email-hash: email_hash が NULL の行） */
  remaining: number
}

export interface BackfillColumnStatus {
  /** `<テーブル>.<列>` */
  column: string
  plaintext: number
  /** 版 → 件数（暗号文の形の値。復号できないものも含む） */
  versions: Record<string, number>
  undecryptable: number
}

export interface BackfillStatusResult {
  action: "status"
  activeVersion: number
  writeEnabled: boolean
  columns: BackfillColumnStatus[]
  emailHashMissing: number
}

export type BackfillResult = BackfillRunResult | BackfillStatusResult

interface Executor {
  execute(query: SQL): PromiseLike<unknown>
}

/** drizzle の db（トランザクションを開けるもの） */
export interface BackfillDb {
  transaction<T>(fn: (tx: Executor) => Promise<T>): Promise<T>
}

export interface BackfillOptions {
  limit?: number
  /** テスト用: 行を読んだ後、書く前に呼ぶ（その間の書き換えを再現する） */
  afterRead?: (row: { table: string; column: string; id: string }) => Promise<void>
}

/** schema の encryptedText の列を集める（AAD・書き戻しの対象の出どころは schema だけ） */
export function backfillTargets(): BackfillTarget[] {
  const targets: BackfillTarget[] = []
  for (const value of Object.values(schema)) {
    if (!is(value, PgTable)) continue
    const tableName = getTableConfig(value).name
    for (const column of Object.values(value as unknown as Record<string, unknown>)) {
      const info = encryptedColumnInfo(column)
      if (!info) continue
      targets.push({ table: tableName, column: (column as { name: string }).name, aad: fieldAad(info.table, info.column) })
    }
  }
  return targets.sort((a, b) => `${a.table}.${a.column}`.localeCompare(`${b.table}.${b.column}`))
}

/** 1 つの文を、statement_timeout を付けた短いトランザクションで流す（すぐコミットする） */
async function run<T>(db: BackfillDb, query: SQL): Promise<T[]> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout = '30s'`)
    return Array.from((await tx.execute(query)) as ArrayLike<T>)
  })
}

function label(target: Pick<BackfillTarget, "table" | "column">): string {
  return `${target.table}.${target.column}`
}

async function guard<T>(name: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof BackfillError || error instanceof BackfillRefusedError) throw error
    throw new BackfillError(name, errorKind(error))
  }
}

function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error
  for (let i = 0; i < 5 && current && typeof current === "object"; i++) {
    if ((current as { code?: unknown }).code === "23505") return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

function resolveLimit(limit: number | undefined): number {
  const value = limit ?? BACKFILL_DEFAULT_LIMIT
  if (!Number.isInteger(value) || value < 1 || value > BACKFILL_MAX_LIMIT) {
    throw new BackfillRefusedError(`limit は 1〜${BACKFILL_MAX_LIMIT} の整数にしてください`)
  }
  return value
}

function emptyFailures(): BackfillFailures {
  return { undecryptable: 0, invalid: 0, duplicate: 0 }
}

/** 復号できなければ null */
function tryDecrypt(value: string, aad: string, keyring: FieldKeyring): string | null {
  try {
    return decryptField(value, aad, keyring)
  } catch {
    return null
  }
}

/** sql.identifier の値（テーブル・列の名前） */
type Ident = ReturnType<typeof sql.identifier>

const id = sql.identifier("id")

function afterCursor(cursor: string | null): SQL {
  return cursor === null ? sql`TRUE` : sql`${id} > ${cursor}`
}

/** 平文（暗号文の形でない値）の条件 */
function plaintextCondition(col: Ident): SQL {
  return sql`${col} IS NOT NULL AND ${col} !~ ${ENVELOPE_SQL_PATTERN}`
}

/** 有効でない版の暗号文の条件 */
function staleCondition(col: Ident, activeVersion: number): SQL {
  return sql`${col} ~ ${ENVELOPE_SQL_PATTERN} AND split_part(${col}, '.', 2) <> ${String(activeVersion)}`
}

async function count(db: BackfillDb, table: Ident, where: SQL): Promise<number> {
  const rows = await run<{ n: number }>(db, sql`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`)
  return Number(rows[0]?.n ?? 0)
}

/**
 * 1 つの列を、条件に合う行を ID の順に読みながら書き直す。
 * transform が null を返した行は書かない（失敗として数える側で扱う）
 */
async function rewriteColumn(
  db: BackfillDb,
  target: BackfillTarget,
  where: (col: Ident) => SQL,
  transform: (value: string) => string | null,
  budget: { left: number },
  result: BackfillRunResult,
  options: BackfillOptions
): Promise<void> {
  const table = sql.identifier(target.table)
  const col = sql.identifier(target.column)
  let cursor: string | null = null
  while (budget.left > 0) {
    const rows: { id: string; value: string }[] = await run(
      db,
      sql`SELECT ${id} AS id, ${col} AS value FROM ${table} WHERE ${where(col)} AND ${afterCursor(cursor)} ORDER BY ${id} LIMIT ${SCAN_BATCH}`
    )
    if (rows.length === 0) return
    for (const row of rows) {
      if (budget.left <= 0) return
      cursor = row.id
      const next = transform(row.value)
      if (next === null) continue
      await options.afterRead?.({ table: target.table, column: target.column, id: row.id })
      const updated = await run(
        db,
        sql`UPDATE ${table} SET ${col} = ${next} WHERE ${id} = ${row.id} AND ${col} = ${row.value} RETURNING ${id}`
      )
      budget.left--
      if (updated.length > 0) result.processed++
      else result.skipped++
    }
  }
}

async function encryptAll(db: BackfillDb, options: BackfillOptions): Promise<BackfillRunResult> {
  const keyring = currentFieldKeyring()
  if (!keyring.writeEnabled) {
    throw new BackfillRefusedError("書き込みの暗号化が無効です（FIELD_ENCRYPTION_WRITE=on にしてから流してください）")
  }
  const budget = { left: resolveLimit(options.limit) }
  const result: BackfillRunResult = { action: "encrypt", processed: 0, skipped: 0, failed: emptyFailures(), remaining: 0 }
  for (const target of backfillTargets()) {
    await guard(label(target), async () => {
      await rewriteColumn(
        db,
        target,
        plaintextCondition,
        // SQL の条件と isEnvelope は同じ判定（fieldCipher の ENVELOPE_SQL_PATTERN）。念のため二重に暗号化しない
        (value) => (isEnvelope(value) ? null : encryptField(value, target.aad, keyring)),
        budget,
        result,
        options
      )
      result.remaining += await count(db, sql.identifier(target.table), plaintextCondition(sql.identifier(target.column)))
    })
  }
  return result
}

async function rekeyAll(db: BackfillDb, options: BackfillOptions): Promise<BackfillRunResult> {
  const keyring = currentFieldKeyring()
  const budget = { left: resolveLimit(options.limit) }
  const result: BackfillRunResult = { action: "rekey", processed: 0, skipped: 0, failed: emptyFailures(), remaining: 0 }
  for (const target of backfillTargets()) {
    await guard(label(target), async () => {
      await rewriteColumn(
        db,
        target,
        (col) => staleCondition(col, keyring.activeVersion),
        (value) => {
          const plain = tryDecrypt(value, target.aad, keyring)
          if (plain === null) {
            result.failed.undecryptable++
            return null
          }
          return encryptField(plain, target.aad, keyring)
        },
        budget,
        result,
        options
      )
      result.remaining += await count(
        db,
        sql.identifier(target.table),
        staleCondition(sql.identifier(target.column), keyring.activeVersion)
      )
    })
  }
  return result
}

async function emailHashAll(db: BackfillDb, options: BackfillOptions): Promise<BackfillRunResult> {
  const keyring = currentFieldKeyring()
  let left = resolveLimit(options.limit)
  const result: BackfillRunResult = { action: "email-hash", processed: 0, skipped: 0, failed: emptyFailures(), remaining: 0 }
  const aad = fieldAad("users", "email")
  await guard("users.email_hash", async () => {
    let cursor: string | null = null
    while (left > 0) {
      const rows: { id: string; email: string }[] = await run(
        db,
        sql`SELECT "id", "email" FROM "users" WHERE "email_hash" IS NULL AND ${afterCursor(cursor)} ORDER BY "id" LIMIT ${SCAN_BATCH}`
      )
      if (rows.length === 0) break
      for (const row of rows) {
        if (left <= 0) break
        cursor = row.id
        const plain = isEnvelope(row.email) ? tryDecrypt(row.email, aad, keyring) : row.email
        if (plain === null) {
          result.failed.undecryptable++
          continue
        }
        const hash = emailLookupHash(plain)
        if (hash === null) {
          result.failed.invalid++
          continue
        }
        await options.afterRead?.({ table: "users", column: "email_hash", id: row.id })
        try {
          const updated = await run(
            db,
            sql`UPDATE "users" SET "email_hash" = ${hash} WHERE "id" = ${row.id} AND "email_hash" IS NULL AND "email" = ${row.email} RETURNING "id"`
          )
          left--
          if (updated.length > 0) result.processed++
          else result.skipped++
        } catch (error) {
          if (!isUniqueViolation(error)) throw error
          // 重複は limit に数えない（先頭に重複がたまっても、後ろのユーザーまで進むように。復号できない行と同じ扱い）
          result.failed.duplicate++
        }
      }
    }
    result.remaining = await count(db, sql.identifier("users"), sql`"email_hash" IS NULL`)
  })
  return result
}

async function statusAll(db: BackfillDb): Promise<BackfillStatusResult> {
  const keyring = currentFieldKeyring()
  const columns: BackfillColumnStatus[] = []
  for (const target of backfillTargets()) {
    const name = label(target)
    columns.push(
      await guard(name, async () => {
        const table = sql.identifier(target.table)
        const col = sql.identifier(target.column)
        const plaintext = await count(db, table, plaintextCondition(col))
        const versionRows = await run<{ v: string; n: number }>(
          db,
          sql`SELECT split_part(${col}, '.', 2) AS v, count(*)::int AS n FROM ${table} WHERE ${col} ~ ${ENVELOPE_SQL_PATTERN} GROUP BY 1 ORDER BY 1`
        )
        const versions: Record<string, number> = {}
        for (const row of versionRows) versions[row.v] = Number(row.n)
        // 復号できない件数は、暗号文の形の値を全部復号して数える（値は返さない）
        let undecryptable = 0
        let cursor: string | null = null
        for (;;) {
          const rows: { id: string; value: string }[] = await run(
            db,
            sql`SELECT ${id} AS id, ${col} AS value FROM ${table} WHERE ${col} ~ ${ENVELOPE_SQL_PATTERN} AND ${afterCursor(cursor)} ORDER BY ${id} LIMIT ${SCAN_BATCH}`
          )
          if (rows.length === 0) break
          for (const row of rows) {
            cursor = row.id
            if (tryDecrypt(row.value, target.aad, keyring) === null) undecryptable++
          }
        }
        return { column: name, plaintext, versions, undecryptable }
      })
    )
  }
  const emailHashMissing = await guard("users.email_hash", () =>
    count(db, sql.identifier("users"), sql`"email_hash" IS NULL`)
  )
  return { action: "status", activeVersion: keyring.activeVersion, writeEnabled: keyring.writeEnabled, columns, emailHashMissing }
}

/** 書き戻しの 1 回の呼び出し */
export async function runBackfill(db: BackfillDb, action: BackfillAction, options: BackfillOptions = {}): Promise<BackfillResult> {
  switch (action) {
    case "encrypt":
      return encryptAll(db, options)
    case "rekey":
      return rekeyAll(db, options)
    case "email-hash":
      return emailHashAll(db, options)
    case "status":
      return statusAll(db)
  }
}
