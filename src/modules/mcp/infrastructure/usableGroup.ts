import { and, arrayContains, eq, gt } from "drizzle-orm"
import { mcpTokens } from "@/infrastructure/db/drizzle/schema"
import type { DbTransaction } from "@/infrastructure/db/ownership"
import { groupAgentsState, type GroupAgents } from "@/modules/e2ee/domain/groupAgents"
import { readGroupAgents } from "@/modules/e2ee/infrastructure/groupAgents"
import type { GroupWriteGuard } from "@/modules/sync/application/services/SyncPushService"
import type { McpScope } from "@/shared/schemas/mcpTokens"
import { GROUP_REASONS } from "../domain/groupReasons"

/**
 * 本人が入っていて、今エージェントに使わせてよいグループの設定。使えなければ null。
 * 使えるかの条件は groupAgentsState だけが持つ（#428）
 */
export async function readUsableAgents(tx: DbTransaction, userId: string, groupId: string): Promise<GroupAgents | null> {
  const agents = await readGroupAgents(tx, groupId)
  if (!agents?.members.some((member) => member.userId === userId)) return null
  return groupAgentsState(agents) === "usable" ? agents : null
}

/**
 * トークンが、取り消されも期限切れにもならずに残っていて、scopes の全部を許しているか。
 * 行はロックしない。取り消しは「お知らせ（users の行）→ トークン」の順に取るので、ここで押さえるとデッドロックになる
 */
async function tokenAllows(tx: DbTransaction, by: AgentCaller, scopes: McpScope[]): Promise<boolean> {
  const [token] = await tx
    .select({ id: mcpTokens.id })
    .from(mcpTokens)
    .where(
      and(
        eq(mcpTokens.id, by.tokenId),
        eq(mcpTokens.userId, by.userId),
        gt(mcpTokens.expiresAt, new Date()),
        arrayContains(mcpTokens.scopes, scopes)
      )
    )
  return token !== undefined
}

/** 呼んだトークンと、その持ち主 */
export interface AgentCaller {
  userId: string
  tokenId: string
}

/**
 * グループに書く操作の 1 つずつで、トークンの許可と、グループを使えるかと、オーナーの削除の許しを確かめ直す（#428）。
 * グループの設定・許可・メンバーを変える処理はグループの行を FOR UPDATE で取るので、確かめてから書き終えるまでに変わらない。
 * 鍵の版は sync.push が確かめる
 */
export function guardAgentWrites(by: AgentCaller, groupId: string): GroupWriteGuard {
  return {
    groupId,
    async refuse(tx, op) {
      if (!(await tokenAllows(tx, by, ["groups", op.type === "delete" ? "delete" : "write"]))) {
        return GROUP_REASONS.unavailable
      }
      const agents = await readUsableAgents(tx, by.userId, groupId)
      if (!agents) return GROUP_REASONS.unavailable
      return op.type === "delete" && !agents.deleteAllowedAt ? GROUP_REASONS.deleteOff : null
    },
  }
}
