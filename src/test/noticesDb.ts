import { and, desc, eq, isNull } from "drizzle-orm"
import type { DrizzleDB } from "@/infrastructure/db/drizzle/client"
import { notifications } from "@/infrastructure/db/drizzle/schema"

/** お知らせ（#376）の実 DB のテストで使う確かめ */
export function createNotices(db: DrizzleDB) {
  /** その人の行の全部（新しい順） */
  const of = (userId: string) =>
    db.select().from(notifications).where(eq(notifications.userId, userId)).orderBy(desc(notifications.createdAt))
  return {
    of,
    /** 種類の一覧（名前の順） */
    async kindsOf(userId: string): Promise<string[]> {
      return (await of(userId)).map(({ kind }) => kind).sort()
    },
    async markAllRead(userId: string): Promise<void> {
      await db
        .update(notifications)
        .set({ readAt: new Date() })
        .where(and(eq(notifications.userId, userId), isNull(notifications.readAt)))
    },
  }
}
