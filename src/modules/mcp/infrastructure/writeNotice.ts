import type { DrizzleDB } from "@/infrastructure/db/drizzle/client"
import type { CountedNotice } from "@/modules/notifications/domain/notificationKinds"
import { runWithNotices } from "@/modules/notifications/infrastructure/runWithNotices"

/** 外部のエージェントが書くことを、本人のお知らせに残す（#433）。見ていない間は、種類ごとに 1 行にまとまり、件数が増える */
export function noteMcpWrite(
  db: Pick<DrizzleDB, "transaction" | "select" | "delete">,
  userId: string,
  notice: CountedNotice
): Promise<void> {
  return runWithNotices(db, (_tx, notices) => notices.add([userId], notice, new Date()))
}
