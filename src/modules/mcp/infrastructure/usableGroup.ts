import type { DbTransaction } from "@/infrastructure/db/ownership"
import { groupAgentsState, type GroupAgents } from "@/modules/e2ee/domain/groupAgents"
import { readGroupAgents } from "@/modules/e2ee/infrastructure/groupAgents"
import type { GroupWriteGuard } from "@/modules/sync/application/services/SyncPushService"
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
 * グループに書く操作の 1 つずつで、使えるかと、削除の許しを確かめ直す（#428）。設定・許可・メンバーを変える処理は
 * グループの行を FOR UPDATE で取るので、確かめてから書き終えるまでに変わらない。鍵の版は sync.push が確かめる
 */
export function guardAgentWrites(userId: string, groupId: string): GroupWriteGuard {
  return {
    groupId,
    async refuse(tx, op) {
      const agents = await readUsableAgents(tx, userId, groupId)
      if (!agents) return GROUP_REASONS.unavailable
      return op.type === "delete" && !agents.deleteAllowedAt ? GROUP_REASONS.deleteOff : null
    },
  }
}
