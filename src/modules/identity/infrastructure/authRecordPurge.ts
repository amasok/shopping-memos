import { lt } from "drizzle-orm"
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js"
import { after } from "next/server"
import type * as schema from "@/infrastructure/db/drizzle/schema"
import {
  authRecordViews,
  authSessions,
  authVerifications,
  emailChanges,
  loginEvents,
} from "@/infrastructure/db/drizzle/schema"
import { safeErrorSummary } from "@/infrastructure/logging/safeErrorSummary"
import { purgeExpiredEmailInvites, purgeExpiredQrInvites } from "@/modules/e2ee/infrastructure/DrizzleGroupInviteRepository"
import { clearExpiredMcpWraps, purgeExpiredMcpTokens } from "@/modules/mcp/infrastructure/DrizzleMcpTokenRepository"
import { purgeExpiredNotifications } from "@/modules/notifications/infrastructure/DrizzleNotificationRepository"
import { accountDeletionEnvironment } from "../domain/services/accountDeletionPolicy"
import { AUTH_RECORD_VIEW_RETENTION_MS, LOGIN_HISTORY_POLICY } from "../domain/services/loginHistoryPolicy"
import { executeDueAccountDeletions } from "./accountDeletionPurge"
import { purgeExpiredOtpEvents } from "./OtpEventRepository"

type Db = PostgresJsDatabase<typeof schema>

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * 期限を過ぎた認証の記録（#306 の design D6）・グループの招待（#300）・お知らせ（#376）・
 * 外部のエージェントのトークン（#304）を消し、期限を過ぎた退会を実行する（#360）。
 * 1 つずつ別の文で流し、1 つが失敗しても残りは続ける。
 * 失敗しても投げない（ログに出すだけ）。
 * now は実際の時刻を渡す（セッションと検証の expires_at は、Better Auth が実際の時刻で書いて確かめるため）
 */
export async function purgeAuthRecords(db: Db, now: Date): Promise<void> {
  const before = (retentionMs: number) => new Date(now.getTime() - retentionMs)
  const steps: [label: string, run: () => PromiseLike<unknown>][] = [
    [
      "ログイン履歴",
      () => db.delete(loginEvents).where(lt(loginEvents.createdAt, before(LOGIN_HISTORY_POLICY.retentionMs))),
    ],
    [
      "アドレスを変えた記録",
      () => db.delete(emailChanges).where(lt(emailChanges.createdAt, before(LOGIN_HISTORY_POLICY.retentionMs))),
    ],
    ["otp_events", () => purgeExpiredOtpEvents(db, now)],
    [
      "閲覧の記録",
      () => db.delete(authRecordViews).where(lt(authRecordViews.createdAt, before(AUTH_RECORD_VIEW_RETENTION_MS))),
    ],
    ["セッション", () => db.delete(authSessions).where(lt(authSessions.expiresAt, now))],
    ["検証", () => db.delete(authVerifications).where(lt(authVerifications.expiresAt, now))],
    ["グループの招待", () => purgeExpiredEmailInvites(db, now)],
    ["グループの QR", () => purgeExpiredQrInvites(db, now)],
    ["お知らせ", () => purgeExpiredNotifications(db, now)],
    ["外部のエージェントの包み", () => clearExpiredMcpWraps(db, now)],
    ["外部のエージェントのトークン", () => purgeExpiredMcpTokens(db, now)],
    // 時間がかかりうるので最後にする
    [
      "退会",
      () => executeDueAccountDeletions(db, { now, environment: accountDeletionEnvironment(process.env.VERCEL_ENV) }),
    ],
  ]
  for (const [label, run] of steps) {
    try {
      await run()
    } catch (error) {
      console.error(`[identity] 期限を過ぎた記録（${label}）の削除に失敗しました: ${safeErrorSummary(error)}`)
    }
  }
}

/** 最後に掃除した時刻。DB の接続ごと（本番ではプロセスに 1 つ）に持ち、ログインと sync.pull で共用する */
const lastPurgedAt = new WeakMap<object, number>()

/** purgeAuthRecords を、プロセスごとに 1 日 1 回まで流す（失敗したら次の日にまた試す） */
export async function purgeAuthRecordsDaily(db: Db, now: Date): Promise<void> {
  const last = lastPurgedAt.get(db)
  if (last !== undefined && now.getTime() - last < DAY_MS) return
  lastPurgedAt.set(db, now.getTime())
  await purgeAuthRecords(db, now)
}

/** purgeAuthRecordsDaily を応答と切り離して流す（認証の hooks の外から使う） */
export function purgeAuthRecordsInBackground(db: Db, now: Date): void {
  const task = purgeAuthRecordsDaily(db, now)
  try {
    after(task)
  } catch {
    // リクエストの外では待たずに流す（失敗は purgeAuthRecords がログに出す）
  }
}
