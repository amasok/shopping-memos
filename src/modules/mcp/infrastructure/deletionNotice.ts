import type { DrizzleDB } from "@/infrastructure/db/drizzle/client"
import { runWithNotices } from "@/modules/notifications/infrastructure/runWithNotices"

/** 外部のエージェントが商品を消すことを、本人のお知らせに残す（#304）。見ていない間は 1 行にまとまる */
export function noteMcpDeletion(db: Pick<DrizzleDB, "transaction" | "select" | "delete">, userId: string): Promise<void> {
  return runWithNotices(db, (_tx, notices) => notices.add([userId], { kind: "mcp_items_deleted" }, new Date()))
}
