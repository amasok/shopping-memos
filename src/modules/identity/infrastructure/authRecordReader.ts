import { randomUUID } from "node:crypto"
import { and, count, desc, eq, gt, gte, isNull, max, ne, or, sql, type SQL } from "drizzle-orm"
import type { PgColumn } from "drizzle-orm/pg-core"
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js"
import { emailLookupHash, findUserIdByEmail } from "@/infrastructure/crypto/emailLookup"
import { EncryptedValueError, rawEncryptedValue, readEncryptedValue } from "@/infrastructure/db/drizzle/encryptedText"
import type * as schema from "@/infrastructure/db/drizzle/schema"
import { authRecordViews, authSessions, loginEvents, otpEvents } from "@/infrastructure/db/drizzle/schema"
import { AUTH_RECORD_VIEW_RETENTION_MS, LOGIN_HISTORY_POLICY } from "../domain/services/loginHistoryPolicy"
import { OTP_POLICY } from "../domain/services/otpAbusePolicy"

type Db = PostgresJsDatabase<typeof schema>

/**
 * 不正ログインの調査のために、1 人の利用者の認証の記録を復号して読む（#306 の design D7）
 *
 * - 読む前に、必ず auth_record_views に閲覧を記録する。記録できなければ例外になり、何も返さない
 * - 種類ごとに新しい順に AUTH_RECORD_PAGE_SIZE 件まで。続きは nextCursor を section と一緒に渡して取る
 * - 残す期間を過ぎた記録（掃除の前の行）は返さない
 * - 復号できない値は { unreadable: true } にする。1 つの値のために全体を失敗にしない
 * - セッションのトークン・メールアドレス・ハッシュの値は、select もしない
 * - 退会した人の残っているログイン履歴は、アドレスの HMAC で引き、departed の印を付ける（#360 の D7）。
 *   同じアドレスで登録し直した人では、今の履歴と並ぶ
 */

export const AUTH_RECORD_PAGE_SIZE = 500
export const AUTH_RECORD_SECTIONS = ["logins", "sessions", "otpEvents", "views"] as const
export type AuthRecordSection = (typeof AUTH_RECORD_SECTIONS)[number]

/** 全利用者の閲覧の件数を数える期間 */
const RECENT_VIEWS_MS = 30 * 24 * 60 * 60 * 1000

/** 復号できない値の印。User-Agent などの文字列と取り違えないよう、文字列にしない */
export type AuthRecordValue = string | { unreadable: true } | null

export interface AuthRecordCursor {
  /** created_at（UTC、マイクロ秒まで） */
  at: string
  id: string
}

export interface AuthRecordPage<T> {
  items: T[]
  nextCursor: string | null
}

/** 記録の持ち主。userId は今の利用者（いなければ null）、lookupHash は退会した人の行を引く値（users.email_hash と同じ計算） */
interface AuthRecordSubject {
  userId: string | null
  lookupHash: string
}

export interface AuthRecords {
  /** departed は、退会した人の記録（利用者の ID を外した行）にだけ付く */
  logins?: AuthRecordPage<{
    at: Date
    method: string
    ip: AuthRecordValue
    userAgent: AuthRecordValue
    departed?: true
  }>
  sessions?: AuthRecordPage<{ at: Date; expiresAt: Date; ip: AuthRecordValue; userAgent: AuthRecordValue }>
  otpEvents?: AuthRecordPage<{ at: Date; kind: string; ip: AuthRecordValue }>
  views?: AuthRecordPage<{ at: Date; reason: AuthRecordValue; ip: AuthRecordValue }>
  /** 全利用者の直近 30 日の閲覧（この閲覧を除く）。身に覚えのない閲覧に気づくため */
  recentViews: { count: number; lastAt: Date | null }
}

export interface AuthRecordRequest {
  /** 正規化したアドレス */
  email: string
  /** otp_events.email_hash の値（OtpEventRepository.hashEmail） */
  emailHash: string
  reason: string
  /** 要求元の IP */
  ip: string
  section?: AuthRecordSection
  cursor?: AuthRecordCursor
}

const CURSOR_PATTERN = /^(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3})(\d{3})~([A-Za-z0-9_-]{1,128})$/

/** nextCursor の文字列を読む。形が違うか、ない日時なら null */
export function parseAuthRecordCursor(value: string): AuthRecordCursor | null {
  const match = CURSOR_PATTERN.exec(value)
  if (!match) return null
  const [, millis, micros, id] = match
  const date = new Date(`${millis}Z`)
  // 2 月 30 日などは、別の日に繰り上がるか Invalid Date になる
  if (Number.isNaN(date.getTime()) || date.toISOString() !== `${millis}Z`) return null
  return { at: `${millis}${micros}`, id }
}

/** created_at をマイクロ秒まで文字にする（Date はミリ秒までで、続きの境目の行を落とすため） */
function cursorTime(createdAt: PgColumn): SQL<string> {
  return sql<string>`to_char(${createdAt}, 'YYYY-MM-DD"T"HH24:MI:SS.US')`
}

/** cursor の行より古い行（並びは created_at・id の降順） */
function olderThan(createdAt: PgColumn, id: PgColumn, cursor: AuthRecordCursor | undefined): SQL | undefined {
  return cursor && sql`(${createdAt}, ${id}) < (${cursor.at}::timestamp, ${cursor.id})`
}

function toPage<Row extends { id: string; cursorAt: string }, T>(rows: Row[], toItem: (row: Row) => T): AuthRecordPage<T> {
  const page = rows.slice(0, AUTH_RECORD_PAGE_SIZE)
  const last = page.at(-1)
  return {
    items: page.map(toItem),
    nextCursor: last && rows.length > page.length ? `${last.cursorAt}~${last.id}` : null,
  }
}

function reveal(column: PgColumn, raw: string | null): AuthRecordValue {
  if (raw === null) return null
  try {
    return readEncryptedValue(column, raw)
  } catch (error) {
    if (error instanceof EncryptedValueError) return { unreadable: true }
    throw error
  }
}

/** セッションの User-Agent は整形せずに保存しているので、長さだけをログイン履歴とそろえる（応答が大きくなりすぎないように） */
function clip(value: AuthRecordValue): AuthRecordValue {
  return typeof value === "string" ? value.slice(0, LOGIN_HISTORY_POLICY.userAgentMaxLength) : value
}

/** 退会した人の行（利用者の ID がなく、アドレスの HMAC が同じ） */
function departedRows(table: typeof loginEvents | typeof authRecordViews, lookupHash: string): SQL | undefined {
  return and(isNull(table.userId), eq(table.emailHash, lookupHash))
}

/** 今の利用者の行と、同じアドレスで退会した人の行 */
function subjectRows(
  table: typeof loginEvents | typeof authRecordViews,
  { userId, lookupHash }: AuthRecordSubject
): SQL | undefined {
  const departed = departedRows(table, lookupHash)
  return userId === null ? departed : or(eq(table.userId, userId), departed)
}

function loginRetention(now: Date): SQL {
  return gte(loginEvents.createdAt, new Date(now.getTime() - LOGIN_HISTORY_POLICY.retentionMs))
}

async function hasDepartedLogins(db: Db, lookupHash: string, now: Date): Promise<boolean> {
  const rows = await db
    .select({ id: loginEvents.id })
    .from(loginEvents)
    .where(and(departedRows(loginEvents, lookupHash), loginRetention(now)))
    .limit(1)
  return rows.length > 0
}

async function readLogins(db: Db, subject: AuthRecordSubject, now: Date, cursor?: AuthRecordCursor) {
  const { id, createdAt } = loginEvents
  const rows = await db
    .select({
      id,
      createdAt,
      userId: loginEvents.userId,
      cursorAt: cursorTime(createdAt),
      method: loginEvents.method,
      ip: rawEncryptedValue(loginEvents.ip),
      userAgent: rawEncryptedValue(loginEvents.userAgent),
    })
    .from(loginEvents)
    .where(and(subjectRows(loginEvents, subject), loginRetention(now), olderThan(createdAt, id, cursor)))
    .orderBy(desc(createdAt), desc(id))
    .limit(AUTH_RECORD_PAGE_SIZE + 1)
  return toPage(rows, (row) => ({
    at: row.createdAt,
    method: row.method,
    ip: reveal(loginEvents.ip, row.ip),
    userAgent: reveal(loginEvents.userAgent, row.userAgent),
    ...(row.userId === null && { departed: true as const }),
  }))
}

async function readSessions(db: Db, userId: string | null, now: Date, cursor?: AuthRecordCursor) {
  // 退会した人のセッションは、利用者と一緒に消えている
  if (userId === null) return { items: [], nextCursor: null }
  const { id, createdAt, expiresAt } = authSessions
  const rows = await db
    .select({
      id,
      createdAt,
      expiresAt,
      cursorAt: cursorTime(createdAt),
      ip: rawEncryptedValue(authSessions.ipAddress),
      userAgent: rawEncryptedValue(authSessions.userAgent),
    })
    .from(authSessions)
    .where(and(eq(authSessions.userId, userId), gt(expiresAt, now), olderThan(createdAt, id, cursor)))
    .orderBy(desc(createdAt), desc(id))
    .limit(AUTH_RECORD_PAGE_SIZE + 1)
  return toPage(rows, (row) => ({
    at: row.createdAt,
    expiresAt: row.expiresAt,
    ip: reveal(authSessions.ipAddress, row.ip),
    userAgent: clip(reveal(authSessions.userAgent, row.userAgent)),
  }))
}

async function readOtpEvents(db: Db, emailHash: string, now: Date, cursor?: AuthRecordCursor) {
  const { id, createdAt } = otpEvents
  const rows = await db
    .select({
      id,
      createdAt,
      cursorAt: cursorTime(createdAt),
      kind: otpEvents.kind,
      ip: rawEncryptedValue(otpEvents.ip),
    })
    .from(otpEvents)
    .where(
      and(
        eq(otpEvents.emailHash, emailHash),
        gte(createdAt, new Date(now.getTime() - OTP_POLICY.retentionMs)),
        olderThan(createdAt, id, cursor)
      )
    )
    .orderBy(desc(createdAt), desc(id))
    .limit(AUTH_RECORD_PAGE_SIZE + 1)
  return toPage(rows, (row) => ({ at: row.createdAt, kind: row.kind, ip: reveal(otpEvents.ip, row.ip) }))
}

async function readViews(db: Db, subject: AuthRecordSubject, viewId: string, now: Date, cursor?: AuthRecordCursor) {
  const { id, createdAt } = authRecordViews
  const rows = await db
    .select({
      id,
      createdAt,
      cursorAt: cursorTime(createdAt),
      reason: rawEncryptedValue(authRecordViews.reason),
      ip: rawEncryptedValue(authRecordViews.ip),
    })
    .from(authRecordViews)
    .where(
      and(
        subjectRows(authRecordViews, subject),
        ne(id, viewId),
        gte(createdAt, new Date(now.getTime() - AUTH_RECORD_VIEW_RETENTION_MS)),
        olderThan(createdAt, id, cursor)
      )
    )
    .orderBy(desc(createdAt), desc(id))
    .limit(AUTH_RECORD_PAGE_SIZE + 1)
  return toPage(rows, (row) => ({
    at: row.createdAt,
    reason: reveal(authRecordViews.reason, row.reason),
    ip: reveal(authRecordViews.ip, row.ip),
  }))
}

async function readRecentViews(db: Db, viewId: string, now: Date): Promise<AuthRecords["recentViews"]> {
  const [row] = await db
    .select({ count: count(), lastAt: max(authRecordViews.createdAt) })
    .from(authRecordViews)
    .where(
      and(ne(authRecordViews.id, viewId), gte(authRecordViews.createdAt, new Date(now.getTime() - RECENT_VIEWS_MS)))
    )
  return { count: row?.count ?? 0, lastAt: row?.lastAt ?? null }
}

/** 閲覧を記録する。退会した人なら、利用者の ID の代わりにアドレスの HMAC で残す。失敗したら例外（呼ぶ側は何も返さない） */
async function recordView(
  db: Db,
  { userId, lookupHash }: AuthRecordSubject,
  { reason, ip }: AuthRecordRequest,
  now: Date
): Promise<string> {
  const id = randomUUID()
  const owner = userId === null ? { emailHash: lookupHash } : { userId }
  await db.insert(authRecordViews).values({ id, ...owner, reason, ip, createdAt: now })
  return id
}

async function isViewRecorded(db: Db, viewId: string): Promise<boolean> {
  const rows = await db.select({ id: authRecordViews.id }).from(authRecordViews).where(eq(authRecordViews.id, viewId))
  return rows.length > 0
}

/**
 * 閲覧を記録してから、認証の記録を読む。その利用者も、期限内の退会した人の履歴もなければ null（閲覧も記録しない）。
 * section を渡すと、その種類だけ（cursor があればその続き）を返す
 */
export async function viewAuthRecords(db: Db, request: AuthRecordRequest, now: Date): Promise<AuthRecords | null> {
  const { email, emailHash, section, cursor } = request
  const lookupHash = emailLookupHash(email)
  if (lookupHash === null) return null
  const userId = await findUserIdByEmail(db, email)
  if (userId === null && !(await hasDepartedLogins(db, lookupHash, now))) return null
  const subject: AuthRecordSubject = { userId, lookupHash }
  const viewId = await recordView(db, subject, request, now)

  const wants = (name: AuthRecordSection) => section === undefined || section === name
  const records: AuthRecords = {
    ...(wants("logins") && { logins: await readLogins(db, subject, now, cursor) }),
    ...(wants("sessions") && { sessions: await readSessions(db, userId, now, cursor) }),
    ...(wants("otpEvents") && { otpEvents: await readOtpEvents(db, emailHash, now, cursor) }),
    ...(wants("views") && { views: await readViews(db, subject, viewId, now, cursor) }),
    recentViews: await readRecentViews(db, viewId, now),
  }
  // 読んでいる間に退会が実行されると、閲覧の記録も利用者と一緒に消える。記録のない閲覧にしない
  // （もう一度送れば、退会した人の記録として、アドレスの HMAC で残る）
  if (!(await isViewRecorded(db, viewId))) throw new Error("閲覧の記録が、読んでいる間に消えました")
  return records
}
