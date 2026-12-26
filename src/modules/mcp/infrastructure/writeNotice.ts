import type { DrizzleDB } from "@/infrastructure/db/drizzle/client"
import { runWithNotices } from "@/modules/notifications/infrastructure/runWithNotices"
import type { McpWriteNote } from "../application/services/writeRequest"

/**
 * 外部のエージェントが書くことを、本人のお知らせに残す（#433）。見ていない間は、種類ごとに 1 行にまとまり、件数が増える。
 * グループに書くとき（note.groupId がある）も、今は同じ種類で本人にだけ残す（#428）
 */
export function noteMcpWrite(
  db: Pick<DrizzleDB, "transaction" | "select" | "delete">,
  userId: string,
  { kind, itemCount }: McpWriteNote
): Promise<void> {
  return runWithNotices(db, (_tx, notices) => notices.add([userId], { kind, itemCount }, new Date()))
}
