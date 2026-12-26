import { and, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm"
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js"
import type * as schema from "@/infrastructure/db/drizzle/schema"
import { notifications } from "@/infrastructure/db/drizzle/schema"
import { parseAgentActivities } from "../domain/agentActivity"
import { NOTIFICATION_KINDS, NOTIFICATION_RETENTION_MS, type NotificationKind } from "../domain/notificationKinds"
import type { NotificationRepository, NoticeSubject, StoredNotice } from "../domain/repositories/NotificationRepository"

type Db = PostgresJsDatabase<typeof schema>

/** お知らせの読み取りと「見た」の書き込み（#376 の design D4）。userId はログイン中の本人のもの */
export class DrizzleNotificationRepository implements NotificationRepository {
  constructor(private readonly db: Db) {}

  async listLatest(userId: string, limit: number): Promise<StoredNotice[]> {
    const rows = await this.db
      .select({
        id: notifications.id,
        kind: notifications.kind,
        groupId: notifications.groupId,
        itemCount: notifications.itemCount,
        details: notifications.details,
        createdAt: notifications.createdAt,
        readAt: notifications.readAt,
      })
      .from(notifications)
      .where(knownKindsOf(userId))
      .orderBy(desc(notifications.createdAt), desc(notifications.id))
      .limit(limit)
    return rows.map(({ details, ...row }) => ({
      ...row,
      kind: row.kind as NotificationKind,
      activities: parseAgentActivities(details),
    }))
  }

  async listUnread(userId: string, limit: number): Promise<NoticeSubject[]> {
    const rows = await this.db
      .select({ kind: notifications.kind, groupId: notifications.groupId })
      .from(notifications)
      .where(and(knownKindsOf(userId), isNull(notifications.readAt)))
      .orderBy(desc(notifications.createdAt), desc(notifications.id))
      .limit(limit)
    return rows.map((row) => ({ ...row, kind: row.kind as NotificationKind }))
  }

  async markRead(userId: string, seen: readonly { id: string; createdAt: Date }[], now: Date): Promise<number> {
    // 条件が空だと、本人の全部の行に当たる
    if (seen.length === 0) return 0
    // 同じ行を書いている出来事のトランザクションは待たない（日時が新しくなるので、どのみち見たことにならない）
    const targets = this.db
      .select({ id: notifications.id })
      .from(notifications)
      .where(
        and(
          eq(notifications.userId, userId),
          isNull(notifications.readAt),
          or(...seen.map(({ id, createdAt }) => and(eq(notifications.id, id), eq(notifications.createdAt, createdAt))))
        )
      )
      .for("update", { skipLocked: true })
    const updated = await this.db
      .update(notifications)
      .set({ readAt: now })
      .where(inArray(notifications.id, targets))
      .returning({ id: notifications.id })
    return updated.length
  }
}

/** 本人の、知っている種類の行。新しい版が書いた種類は、件数の上限の中に数えない */
function knownKindsOf(userId: string) {
  return and(eq(notifications.userId, userId), inArray(notifications.kind, NOTIFICATION_KINDS))
}

/**
 * 期限を過ぎたお知らせを消し、消した件数を返す。見たかどうかによらない。
 * 書いている途中の行は待たずに飛ばす（お知らせを書く側と、行を取る順が違うため）。残った行は次の日に消える
 */
export async function purgeExpiredNotifications(db: Pick<Db, "delete">, now: Date): Promise<number> {
  const expired = lt(notifications.createdAt, new Date(now.getTime() - NOTIFICATION_RETENTION_MS))
  const deleted = await db
    .delete(notifications)
    .where(
      sql`${notifications.id} IN (SELECT ${notifications.id} FROM ${notifications} WHERE ${expired} FOR UPDATE SKIP LOCKED)`
    )
    .returning({ id: notifications.id })
  return deleted.length
}
