import { and, eq, lte, sql } from "drizzle-orm"
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js"
import type * as schema from "@/infrastructure/db/drizzle/schema"
import { users } from "@/infrastructure/db/drizzle/schema"
import { safeErrorSummary } from "@/infrastructure/logging/safeErrorSummary"

/** sync.pull で書くのは 1 日に 1 回まで */
export const SEEN_INTERVAL_MS = 24 * 60 * 60 * 1000

/**
 * 最後に使った日時（users.last_seen_at）を now にする（#299。移行しない利用者のデータを期限で消すときの起点）。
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
    await db
      .update(users)
      // updated_at は利用者の情報を変えた時刻なので、$onUpdate で進めない
      .set({ lastSeenAt: now, updatedAt: sql`${users.updatedAt}` })
      .where(and(eq(users.id, userId), lte(users.lastSeenAt, new Date(now.getTime() - minIntervalMs))))
  } catch (error) {
    console.error(`[identity] 最後に使った日時の記録に失敗しました: ${safeErrorSummary(error)}`)
  }
}
