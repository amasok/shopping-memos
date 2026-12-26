import type { DrizzleDB } from "@/infrastructure/db/drizzle/client"
import { lockGroupsForWrite } from "@/modules/e2ee/infrastructure/groupEncryptionState"
import type { GroupAgentNotificationKind } from "@/modules/notifications/domain/notificationKinds"
import { runWithNotices } from "@/modules/notifications/infrastructure/runWithNotices"
import { parseE1Envelope } from "@/shared/schemas/e2ee"
import type { McpWriteNote } from "../application/services/writeRequest"
import { GROUP_REASONS } from "../domain/groupReasons"
import { checkAgentWrite, type AgentCaller } from "./usableGroup"

/** グループの商品への操作は、メンバーの全員に知らせる種類にする。リストの作成は、グループでも持ち主だけに知らせる */
const GROUP_KINDS: Partial<Record<McpWriteNote["kind"], GroupAgentNotificationKind>> = {
  mcp_items_added: "group_agent_items_added",
  mcp_items_updated: "group_agent_items_updated",
  mcp_items_deleted: "group_agent_items_deleted",
}

/**
 * 外部のエージェントが書くことを、お知らせに残す（#433・#428）。見ていない間は、種類とグループごとに 1 行にまとまり、件数が増える。
 * グループに書くなら、残すのと同じトランザクションで、今も書けるかを確かめる。書けなければ、だれにも残さずに理由を返す。
 * ロックは「グループの行（共有）→ users」の順に取る。グループの設定の変更・削除・退会と同じ順なので、向き合って待たない
 */
export function noteMcpWrite(
  db: Pick<DrizzleDB, "transaction" | "select" | "delete">,
  by: AgentCaller,
  { kind, itemCount, groupId, groupKeyId, deletedNames }: McpWriteNote
): Promise<string | null> {
  return runWithNotices(db, async (tx, notices) => {
    const now = new Date()
    if (groupId === undefined) {
      await notices.add([by.userId], { kind, itemCount }, now)
      return null
    }
    const group = (await lockGroupsForWrite(tx, [groupId])).get(groupId)
    const checked = await checkAgentWrite(tx, by, groupId, kind === "mcp_items_deleted" ? "delete" : "write")
    if (typeof checked === "string") return checked
    if (!group) return GROUP_REASONS.unavailable
    if (group.rotationNeededAt) return GROUP_REASONS.keyChanging
    // 包んだ後に鍵が替わった。前の鍵の値は、この後の sync.push で断られるので、書かないことを知らせない
    if (!groupKeyId || groupKeyId !== group.currentKeyId) return GROUP_REASONS.keyChanging
    if (deletedNames) {
      // 名前はこのお知らせに残るので、値そのものも確かめる。抜けた人の持つ前の鍵の値や平文を、新しく残さない
      const envelope = parseE1Envelope(deletedNames.value)
      if (envelope?.scope !== "group" || envelope.keyId !== groupKeyId) return GROUP_REASONS.keyChanging
    }

    const groupKind = GROUP_KINDS[kind]
    if (groupKind) {
      const memberIds = checked.members.map((member) => member.userId)
      const action = { userId: by.userId, itemCount, deleted: deletedNames }
      await notices.add(memberIds, { kind: groupKind, groupId, by: action }, now)
    } else {
      await notices.add([by.userId], { kind, itemCount }, now)
    }
    return null
  })
}
