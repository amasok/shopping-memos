import { lt } from "drizzle-orm"
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js"
import { after } from "next/server"
import type * as schema from "@/infrastructure/db/drizzle/schema"
import { authRecordViews, authSessions, authVerifications, loginEvents } from "@/infrastructure/db/drizzle/schema"
import { safeErrorSummary } from "@/infrastructure/logging/safeErrorSummary"
import { purgeExpiredEmailInvites, purgeExpiredQrInvites } from "@/modules/e2ee/infrastructure/DrizzleGroupInviteRepository"
import { AUTH_RECORD_VIEW_RETENTION_MS, LOGIN_HISTORY_POLICY } from "../domain/services/loginHistoryPolicy"
import { purgeExpiredOtpEvents } from "./OtpEventRepository"

type Db = PostgresJsDatabase<typeof schema>

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * 期限を過ぎた認証の記録と、グループの招待（#300）を消す（#306 の design D6）。1 つずつ別の文で消し、1 つが失敗しても残りは続ける。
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
    ["otp_events", () => purgeExpiredOtpEvents(db, now)],
    [
      "閲覧の記録",
      () => db.delete(authRecordViews).where(lt(authRecordViews.createdAt, before(AUTH_RECORD_VIEW_RETENTION_MS))),
    ],
    ["セッション", () => db.delete(authSessions).where(lt(authSessions.expiresAt, now))],
    ["検証", () => db.delete(authVerifications).where(lt(authVerifications.expiresAt, now))],
    ["グループの招待", () => purgeExpiredEmailInvites(db, now)],
    ["グループの QR", () => purgeExpiredQrInvites(db, now)],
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
