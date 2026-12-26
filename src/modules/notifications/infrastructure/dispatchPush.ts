import type { PostgresJsDatabase } from "drizzle-orm/postgres-js"
import type * as schema from "@/infrastructure/db/drizzle/schema"
import { errorKind } from "@/infrastructure/logging/safeErrorSummary"
import { policies } from "@/infrastructure/rate-limit/policies"
import { pushCategoryOf, type NotificationKind, type PushCategory } from "../domain/notificationKinds"
import { parsePushEndpoint } from "../domain/pushEndpoint"
import {
  currentPushEnvironment,
  DrizzlePushSubscriptionRepository,
  type PushRegistration,
  type PushTarget,
} from "./DrizzlePushSubscriptionRepository"
import { currentVapidKeys, encryptPushCategory, vapidAuthorization, type VapidKeys } from "./webPush"

/** 同時に送る件数 */
const CONCURRENCY = 5
const SEND_TIMEOUT_MS = 5_000
const TOTAL_TIMEOUT_MS = 20_000
/** 端末がオフラインの間、配信元に預かってもらう秒数 */
const TTL_SEC = 86_400

/** 書いたお知らせ */
export interface WrittenNotice {
  userId: string
  kind: NotificationKind
  /** グループに関わらない種類では空文字 */
  groupId: string
}

interface Message {
  userId: string
  category: PushCategory
}

/**
 * 書いたお知らせを、受け取る人の端末にプッシュで送る（#376 の design D7）。コミットの後に、応答と切り離して呼ぶ。
 * 投げず、送り直さない（送れなくても、アプリの中のお知らせは残る）。
 * ログには、送り先の URL・鍵・利用者を出さない（出すのは、配信元のホストとステータスだけ）
 */
export async function dispatchPush(
  db: Pick<PostgresJsDatabase<typeof schema>, "select" | "delete" | "transaction">,
  notices: readonly WrittenNotice[]
): Promise<void> {
  try {
    const vapid = currentVapidKeys()
    if (!vapid) return
    const repository = new DrizzlePushSubscriptionRepository(db)
    const userIds = [...new Set(notices.map(({ userId }) => userId))]
    const targets = await repository.listTargets(userIds, currentPushEnvironment(), new Date())
    const reachable = new Set(targets.map(({ userId }) => userId))
    const messages = await withinLimits(notices.filter(({ userId }) => reachable.has(userId)))

    const jobs = messages.flatMap(({ userId, category }) =>
      targets.filter((target) => target.userId === userId).map((target) => ({ target, category }))
    )
    const deadline = AbortSignal.timeout(TOTAL_TIMEOUT_MS)
    const queue = jobs.values()
    const work = async () => {
      for (const { target, category } of queue) {
        if (deadline.aborted) return
        if (!(await isGone(target, category, vapid, deadline))) continue
        // 消せなくても、ほかの端末への送信は続ける（次に送ったときに、また消す）
        await repository.deleteById(target.id).catch((error: unknown) => {
          console.error(`[push] なくなった登録を消せませんでした: ${errorKind(error)}`)
        })
      }
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, work))
  } catch (error) {
    console.error(`[push] プッシュ通知を送れませんでした: ${errorKind(error)}`)
  }
}

/** 量の上限を超えていないものだけを選ぶ。同じ人への同じ区分は、端末では 1 つに置き換わるので、1 回だけ送る */
async function withinLimits(notices: readonly WrittenNotice[]): Promise<Message[]> {
  const messages: Message[] = []
  for (const { userId, kind, groupId } of notices) {
    const category = pushCategoryOf(kind)
    if (messages.some((message) => message.userId === userId && message.category === category)) continue
    if (await isWithinLimit(userId, kind, groupId)) messages.push({ userId, category })
  }
  return messages
}

async function isWithinLimit(userId: string, kind: NotificationKind, groupId: string): Promise<boolean> {
  const category = pushCategoryOf(kind)
  // エージェントの操作は、自分の上限だけを数える。くり返しで、パスキーの追加などの安全の枠を使い切らせない
  // 本人の分と、グループのほかの人の分は、合わせて数える
  if (kind === "mcp_items_deleted" || kind === "group_agent_items_deleted") {
    return (await policies.pushMcpDeletionPerUser.check(userId)).ok
  }
  if (category === "agent") return (await policies.pushMcpWritePerUser.check(userId)).ok
  if (category === "safety") return (await policies.pushSafetyPerUser.check(userId)).ok
  // 同じグループのくり返しで、相手の 1 日の枠を減らさないよう、先にこちらを数える
  if (!(await policies.pushGroupPerKind.check(`${userId}:${kind}:${groupId}`)).ok) return false
  return (await policies.pushGroupPerUser.check(userId)).ok
}

/** 1 台に送る。配信元が、その購読はもうないと答えたら true。ほかの失敗はログに出すだけにする */
async function isGone(
  target: PushTarget,
  category: PushCategory,
  vapid: VapidKeys,
  deadline: AbortSignal
): Promise<boolean> {
  let registration: PushRegistration
  try {
    registration = target.read()
  } catch {
    // 読めない列の名前は、encryptedText がログに出す
    return false
  }
  // 登録のときにも確かめているが、信用できない URL なので、送る直前にも確かめる
  const url = parsePushEndpoint(registration.endpoint)
  if (!url) {
    console.error("[push] 送ってはいけない送り先を飛ばしました")
    return false
  }
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: vapidAuthorization(url.origin, vapid, new Date()),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: String(TTL_SEC),
        Urgency: "high",
      },
      body: new Uint8Array(encryptPushCategory(category, registration)),
      cache: "no-store",
      // 転送先は確かめていないので、追わない（3xx は失敗にする）
      redirect: "manual",
      signal: AbortSignal.any([AbortSignal.timeout(SEND_TIMEOUT_MS), deadline]),
    })
    // 本文は、大きさが分からないので読まない
    await response.body?.cancel()
    if (response.status === 404 || response.status === 410) return true
    if (!response.ok) console.error(`[push] ${url.hostname} が ${response.status} を返しました`)
  } catch (error) {
    // エラーの文言には URL が入りうるので、種類だけを出す
    console.error(`[push] ${url.hostname} に送れませんでした: ${errorKind(error)}`)
  }
  return false
}
