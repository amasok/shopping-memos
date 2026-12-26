import { and, eq, isNull, lte, max, sql } from "drizzle-orm"
import type { DrizzleDB } from "@/infrastructure/db/drizzle/client"
import {
  authSessions,
  dormantPurgeNotices,
  e2eeKeySets,
  mcpTokens,
  syncOperations,
  users,
} from "@/infrastructure/db/drizzle/schema"
import type { DbTransaction } from "@/infrastructure/db/ownership"
import type { DormantPurgeConfig } from "@/infrastructure/env/switches"
import { safeErrorSummary } from "@/infrastructure/logging/safeErrorSummary"
import { normalizeEmail } from "@/shared/schemas/email"
import {
  DAY_MS,
  FIRST_NOTICE_DAYS,
  dormantDeadline,
  dormantSchedule,
  type DormantSchedule,
} from "../domain/dormantPolicy"
import { lockOutWrites, readKeySet } from "../infrastructure/DrizzleKeySetRepository"
import type { Reader } from "../infrastructure/encryptedRows"
import { deleteOperations } from "../infrastructure/operationLog"
import { deletePlaintextOnlyRows, findPlaintextOnlyRows, type PlaintextOnlyRows } from "../infrastructure/personalRows"

/**
 * E2EE に移らないまま来なくなった利用者の、平文の個人のデータを、知らせてから消す（#299 の段階 6。design-dormant.md）。
 * 保守用の API から、運営者が手で流したときだけ動く。戻せない処理なので、迷うものは消さない。
 * 応答は件数だけで、ログにも、だれのことかとメールアドレスを出さない
 */

/** 1 回の呼び出しで知らせる・消す人数 */
export const DORMANT_DEFAULT_LIMIT = 20
export const DORMANT_MAX_LIMIT = 100
/** 次の人を始めてよい時間（保守用の API の上限は 60 秒） */
const MAX_DURATION_MS = 30 * 1000

export interface DormantOptions {
  /** 期限の設定。決まっていなければ null で、何もしない */
  config: DormantPurgeConfig | null
  now?: () => Date
}

export interface DormantRunOptions extends DormantOptions {
  limit?: number
}

export interface DormantRunResult {
  /** 期限の設定があるか。false なら何もしていない */
  enabled: boolean
  /** 知らせた・消した人数 */
  processed: number
  /** 失敗した人数（次の回にまた試す） */
  failed: number
  /** 人数か時間の上限で止まり、まだ見ていない人がいるか */
  more: boolean
}

/** 期限の設定がないときの結果 */
export const DORMANT_DISABLED: Readonly<DormantRunResult> = { enabled: false, processed: 0, failed: 0, more: false }

export interface DormantStatus {
  enabled: boolean
  /** 最後に使ってから期限の日数が過ぎた対象の人数（知らせの猶予の中の人も含む） */
  overdue: number
  /** 30 日以内に期限の日数が過ぎる対象の人数 */
  dueWithin30Days: number
  /** 今 dormant-notify で知らせる人数 */
  notifyDue: number
  /** 知らせを送ってある対象の人数 */
  notified30d: number
  notified7d: number
  /** 今 dormant-purge で消える人数 */
  purgeable: number
  /** 値を復号できないなどで、判定できなかった人数 */
  failed: number
}

/** 消す前の知らせを送る。送れたと確かめられなければ投げる */
export interface DormantNoticeSender {
  send(email: string, purgeAfter: Date): Promise<void>
  /** 送信数の監視に数える。投げない */
  countSent(email: string): Promise<void>
}

interface DormantTarget {
  schedule: DormantSchedule
  rows: PlaintextOnlyRows
}

/**
 * 対象の判定（知らせ・削除・status で共通）。対象でなければ null
 * 1. 移行済みでない
 * 2. 期限の 30 日前を過ぎている。最後に使った日時は、last_seen_at と、残っているセッションの更新と、
 *    外部のエージェントのトークンを最後に使った日時の、いちばん遅いもの（last_seen_at の記録に失敗した人や、
 *    エージェントだけで使っている人を、来なくなった人に数えない）
 * 3. 消してよい平文の個人の行がある（findPlaintextOnlyRows）
 * lock は、利用者の書き込みを止めて users の行をロックしたトランザクションの中でだけ使う
 */
async function findTarget(
  executor: Reader,
  userId: string,
  config: DormantPurgeConfig,
  now: Date,
  options: { lock?: boolean } = {}
): Promise<DormantTarget | null> {
  if ((await readKeySet(executor, userId))?.migratedAt) return null
  const [user] = await executor.select({ lastSeenAt: users.lastSeenAt }).from(users).where(eq(users.id, userId))
  if (!user) return null
  const [session] = await executor
    .select({ at: max(authSessions.updatedAt) })
    .from(authSessions)
    .where(eq(authSessions.userId, userId))
  const [agent] = await executor
    .select({ at: max(mcpTokens.lastUsedAt) })
    .from(mcpTokens)
    .where(eq(mcpTokens.userId, userId))
  const lastUsedAt = [session?.at, agent?.at].reduce<Date>(
    (latest, at) => (at && at > latest ? at : latest),
    user.lastSeenAt
  )
  if (now.getTime() < dormantDeadline(lastUsedAt, config).getTime() - FIRST_NOTICE_DAYS * DAY_MS) return null

  const rows = await findPlaintextOnlyRows(executor, userId, options)
  if (!rows) return null
  const notices = await executor
    .select({ kind: dormantPurgeNotices.kind, sentAt: dormantPurgeNotices.sentAt })
    .from(dormantPurgeNotices)
    .where(eq(dormantPurgeNotices.userId, userId))
  const schedule = dormantSchedule(
    {
      lastUsedAt,
      rowsChangedAt: rows.changedAt,
      notices: Object.fromEntries(notices.map(({ kind, sentAt }) => [kind, sentAt])),
    },
    config,
    now
  )
  return { schedule, rows }
}

/** 対象かもしれない人の ID（行の値を読まずに絞る）。失敗が続く人が毎回先頭にならないよう、毎回違う順にする */
async function findCandidates(db: DrizzleDB, { days, startsAt }: DormantPurgeConfig, now: Date): Promise<string[]> {
  const cutoff = new Date(now.getTime() - (days - FIRST_NOTICE_DAYS) * DAY_MS)
  if (cutoff < startsAt) return []
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .leftJoin(e2eeKeySets, eq(e2eeKeySets.userId, users.id))
    .where(and(isNull(e2eeKeySets.migratedAt), lte(users.lastSeenAt, cutoff)))
    .orderBy(sql`random()`)
  return rows.map(({ id }) => id)
}

/** 候補を 1 人ずつ流す。1 人の失敗では止めない */
async function runEach(
  db: DrizzleDB,
  label: string,
  { config, limit = DORMANT_DEFAULT_LIMIT, now = () => new Date() }: DormantRunOptions,
  work: (userId: string, config: DormantPurgeConfig) => Promise<boolean>
): Promise<DormantRunResult> {
  if (!config) return DORMANT_DISABLED
  const result: DormantRunResult = { enabled: true, processed: 0, failed: 0, more: false }
  const startedAt = performance.now()
  for (const userId of await findCandidates(db, config, now())) {
    if (result.processed >= limit || performance.now() - startedAt >= MAX_DURATION_MS) return { ...result, more: true }
    try {
      if (await work(userId, config)) result.processed++
    } catch (error) {
      result.failed++
      console.error(`[e2ee] ${label}に失敗しました: ${safeErrorSummary(error)}`)
    }
  }
  return result
}

/** 知らせの時期に入った対象の人に、メールを送って記録する */
export async function notifyDormantUsers(
  db: DrizzleDB,
  sender: DormantNoticeSender,
  options: DormantRunOptions
): Promise<DormantRunResult> {
  const now = options.now ?? (() => new Date())
  return runEach(db, "期限で消す前の知らせ", options, async (userId, config) => {
    const email = await db.transaction((tx) => notifyInTransaction(tx, sender, userId, config, now()))
    if (email === null) return false
    await sender.countSent(email)
    return true
  })
}

/** 知らせたら宛先を返す。知らせる時期でなければ null */
async function notifyInTransaction(
  tx: DbTransaction,
  sender: DormantNoticeSender,
  userId: string,
  config: DormantPurgeConfig,
  now: Date
): Promise<string | null> {
  await tx.execute(sql`SET LOCAL statement_timeout = '30s'`)
  // 同時に流しても 2 通送らない。送る間に本人のログインを待たせないよう、利用者の行はロックしない
  const [lock] = (await tx.execute(
    sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${`dormant-notify:${userId}`}, 0)) AS locked`
  )) as unknown as { locked: boolean }[]
  if (!lock.locked) return null
  const target = await findTarget(tx, userId, config, now)
  const kind = target?.schedule.dueNotice
  if (!target || !kind) return null
  const [user] = await tx.select({ email: users.email }).from(users).where(eq(users.id, userId))
  const email = normalizeEmail(user?.email)
  if (!email) throw new Error("宛先のメールアドレスが正しくありません")

  // 送れてから記録する。記録の前に止まったら、消す側には送っていないものと見え、次の回にもう一度送る。
  // sentAt は送り始めた時刻にし、送っている間に使った人の知らせは無効にする（dormantSchedule）
  await sender.send(email, target.schedule.purgeAfter)
  if (kind === "30d") await tx.delete(dormantPurgeNotices).where(eq(dormantPurgeNotices.userId, userId))
  await tx
    .insert(dormantPurgeNotices)
    .values({ userId, kind, sentAt: now })
    .onConflictDoUpdate({
      target: [dormantPurgeNotices.userId, dormantPurgeNotices.kind],
      set: { sentAt: now },
    })
  return email
}

/** 期限を過ぎ、知らせを 2 回とも送った対象の人の、平文の個人の行と操作の記録を消す */
export async function purgeDormantUsers(db: DrizzleDB, options: DormantRunOptions): Promise<DormantRunResult> {
  const now = options.now ?? (() => new Date())
  return runEach(db, "期限を過ぎた個人のデータの削除", options, async (userId, config) => {
    // ほとんどの候補はまだ消せないので、ロックを取る前に外す
    if (!(await findTarget(db, userId, config, now()))?.schedule.canPurge) return false
    return db.transaction((tx) => purgeInTransaction(tx, userId, config, now()))
  })
}

/** ロックの順は、退会の実行（accountDeletionExecution）と同じ「鍵の組 → 本人の users の行 → データの行」 */
async function purgeInTransaction(
  tx: DbTransaction,
  userId: string,
  config: DormantPurgeConfig,
  now: Date
): Promise<boolean> {
  await tx.execute(sql`SET LOCAL statement_timeout = '30s'`)
  // 同期の書き込み・移行・グループの削除を止める
  const keySet = await lockOutWrites(tx, userId)
  // ログイン（セッションの追加と last_seen_at）と、鍵の準備を止める
  await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update")
  // ロックの間に鍵の準備が済んだなら、使っている人
  if (!keySet && (await readKeySet(tx, userId))) return false

  const target = await findTarget(tx, userId, config, now, { lock: true })
  if (!target?.schedule.canPurge) return false
  await deletePlaintextOnlyRows(tx, target.rows)
  await deleteOperations(tx, eq(syncOperations.userId, userId))
  await tx.delete(dormantPurgeNotices).where(eq(dormantPurgeNotices.userId, userId))
  return true
}

/** 保守用の API の status に出す人数 */
export async function readDormantStatus(
  db: DrizzleDB,
  { config, now = () => new Date() }: DormantOptions
): Promise<DormantStatus> {
  const status: DormantStatus = {
    enabled: config !== null,
    overdue: 0,
    dueWithin30Days: 0,
    notifyDue: 0,
    notified30d: 0,
    notified7d: 0,
    purgeable: 0,
    failed: 0,
  }
  if (!config) return status
  const at = now()
  for (const userId of await findCandidates(db, config, at)) {
    try {
      const target = await findTarget(db, userId, config, at)
      if (!target) continue
      const { deadline, dueNotice, notified, canPurge } = target.schedule
      if (at >= deadline) status.overdue++
      else status.dueWithin30Days++
      if (dueNotice) status.notifyDue++
      if (notified["30d"]) status.notified30d++
      if (notified["7d"]) status.notified7d++
      if (canPurge) status.purgeable++
    } catch (error) {
      status.failed++
      console.error(`[e2ee] 期限で消す対象の判定に失敗しました: ${safeErrorSummary(error)}`)
    }
  }
  return status
}
