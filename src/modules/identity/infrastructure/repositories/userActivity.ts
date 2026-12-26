import { and, eq, lte, sql } from "drizzle-orm"
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js"
import type * as schema from "@/infrastructure/db/drizzle/schema"
import { dormantPurgeNotices, users } from "@/infrastructure/db/drizzle/schema"
import { safeErrorSummary } from "@/infrastructure/logging/safeErrorSummary"

/** 同期（sync.pull・sync.push）で書くのは 1 日に 1 回まで */
export const SEEN_INTERVAL_MS = 24 * 60 * 60 * 1000

/**
 * 最後に使った日時（users.last_seen_at）を now にする（#299。移行しない利用者のデータを期限で消すときの起点）。
 * 書いたら、消す前の知らせの記録も消す（また来なくなったら、30 日前から知らせ直す）。
 * minIntervalMs を渡すと、前の記録からそれだけたっているときだけ書く。
 * 記録に失敗しても、ログインや同期は止めない（ログに出すだけ）
 */
export async function recordUserSeen(
  db: PostgresJsDatabase<typeof schema>,
  userId: string,
  now: Date,
  { minIntervalMs = 0 }: { minIntervalMs?: number } = {}
): Promise<void> {
  try {
    const updated = await db
      .update(users)
      // updated_at は利用者の情報を変えた時刻なので、$onUpdate で進めない
      .set({ lastSeenAt: now, updatedAt: sql`${users.updatedAt}` })
      .where(and(eq(users.id, userId), lte(users.lastSeenAt, new Date(now.getTime() - minIntervalMs))))
      .returning({ id: users.id })
    // 消せなくても、last_seen_at より前の知らせは無効として扱う（dormantPolicy）
    if (updated.length > 0) await db.delete(dormantPurgeNotices).where(eq(dormantPurgeNotices.userId, userId))
  } catch (error) {
    console.error(`[identity] 最後に使った日時の記録に失敗しました: ${safeErrorSummary(error)}`)
  }
}
