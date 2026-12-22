import { randomUUID } from "node:crypto"
import { and, count, eq, gt } from "drizzle-orm"
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js"
import type * as schema from "@/infrastructure/db/drizzle/schema"
import { loginEvents } from "@/infrastructure/db/drizzle/schema"
import { safeErrorSummary } from "@/infrastructure/logging/safeErrorSummary"
import {
  LOGIN_HISTORY_POLICY,
  exceedsLoginHistoryLimit,
  loginHistoryIp,
  loginHistoryUserAgent,
  loginMethodOf,
} from "../domain/services/loginHistoryPolicy"

export interface LoginRecordInput {
  userId: string
  /** セッションを作った認証の API のパス（方法の判定に使う） */
  path: string | null | undefined
  /** 作ったセッションの値（IPv6 は /64 に丸めてある。取れなければ空） */
  ipAddress: string | null | undefined
  userAgent: string | null | undefined
}

/** ログイン履歴（login_events）の書き込み（#306 の design D5）。IP と User-Agent は列の型が暗号化する */
export class LoginEventRepository {
  constructor(private readonly db: PostgresJsDatabase<typeof schema>) {}

  /**
   * 成功したログインを 1 件残す。直近 24 時間の上限に達していれば残さない（同時のログインで数件超えるのは受け入れる）。
   * 失敗しても投げない（ログインを止めない）。ログには値を出さない
   */
  async record({ userId, path, ipAddress, userAgent }: LoginRecordInput, now: Date): Promise<void> {
    try {
      const since = new Date(now.getTime() - LOGIN_HISTORY_POLICY.windowMs)
      const [recent] = await this.db
        .select({ n: count() })
        .from(loginEvents)
        .where(and(eq(loginEvents.userId, userId), gt(loginEvents.createdAt, since)))
      if (exceedsLoginHistoryLimit(recent?.n ?? 0)) {
        console.warn("[identity] ログイン履歴が 1 日の上限に達したので、このログインを履歴に残しませんでした")
        return
      }
      await this.db.insert(loginEvents).values({
        id: randomUUID(),
        userId,
        method: loginMethodOf(path),
        ip: loginHistoryIp(ipAddress),
        userAgent: loginHistoryUserAgent(userAgent),
        createdAt: now,
      })
    } catch (error) {
      console.error(`[identity] ログイン履歴の記録に失敗しました: ${safeErrorSummary(error)}`)
    }
  }
}
