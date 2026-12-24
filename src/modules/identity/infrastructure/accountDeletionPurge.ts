import { and, eq, lte, sql } from "drizzle-orm"
import { notifyGroupKeyLoss } from "@/infrastructure/auth/groupKeyLossMail"
import { notifyByEmail, notifyUserById } from "@/infrastructure/auth/notifyUserById"
import type { DrizzleDB } from "@/infrastructure/db/drizzle/client"
import { accountDeletions } from "@/infrastructure/db/drizzle/schema"
import { safeErrorSummary } from "@/infrastructure/logging/safeErrorSummary"
import { executeAccountDeletion, type AccountDeletionResult } from "./accountDeletionExecution"

/** 1 回の掃除で読む、期限を過ぎた申し込みの数。失敗が続く申し込みがあっても、その後ろの人まで届くように、実行する数より多く読む */
const MAX_CANDIDATES = 50
/** 1 回の掃除で実行（延期を含む）する人数と、次の人を始めてよい時間 */
const MAX_EXECUTIONS = 5
const MAX_DURATION_MS = 20 * 1000

const NOTICE_LABEL = "退会の通知"

export interface DueDeletionOptions {
  now: Date
  /** 今の環境（accountDeletionEnvironment）。違う環境で受けた申し込みは読まない */
  environment: string
  /** 経過時間を計る時計（ミリ秒）。テストで差し替える */
  clock?: () => number
}

/**
 * 期限を過ぎた退会を、毎回違う順に 1 人ずつ実行し、メールを送る（#360 の design D6）。
 * 1 人の失敗では止めない（次の掃除でやり直す）。ログには、だれの申し込みかを出さない
 */
export async function executeDueAccountDeletions(
  db: Pick<DrizzleDB, "select" | "delete" | "transaction">,
  { now, environment, clock = Date.now }: DueDeletionOptions
): Promise<void> {
  const startedAt = clock()
  const due = await db
    .select({ userId: accountDeletions.userId })
    .from(accountDeletions)
    .where(and(eq(accountDeletions.environment, environment), lte(accountDeletions.executeAfter, now)))
    // 決まった順だと、時間切れまでかかって失敗する人が毎回先頭になり、後ろの人がいつまでも実行されない
    .orderBy(sql`random()`)
    .limit(MAX_CANDIDATES)
  let executions = 0
  for (const { userId } of due) {
    if (executions >= MAX_EXECUTIONS || clock() - startedAt >= MAX_DURATION_MS) return
    try {
      const result = await executeAccountDeletion(db, userId, { now, environment })
      if (result.status !== "skipped") executions++
      await sendNotices(userId, result)
    } catch (error) {
      console.error(`[identity] 退会の実行に失敗しました: ${safeErrorSummary(error)}`)
    }
  }
}

/** コミットの後に送る。取り消された人・ほかのプロセスが実行した人には送らない */
async function sendNotices(userId: string, result: AccountDeletionResult): Promise<void> {
  if (result.status === "postponed") {
    const { executeAfter, groups } = result
    await notifyUserById(userId, NOTICE_LABEL, { kind: "account-deletion-postponed", executeAfter })
    await notifyGroupKeyLoss(userId, groups, executeAfter)
  } else if (result.status === "executed" && result.email !== null) {
    await notifyByEmail(result.email, NOTICE_LABEL, { kind: "account-deletion-executed" })
  }
}
