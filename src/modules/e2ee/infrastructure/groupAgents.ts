import { and, asc, eq, inArray, isNotNull, isNull } from "drizzle-orm"
import { groupMembers, groups } from "@/infrastructure/db/drizzle/schema"
import type { DbTransaction } from "@/infrastructure/db/ownership"
import type { NoticeWriter } from "@/modules/notifications/infrastructure/runWithNotices"
import { planAgentsNotices, withoutMember, type GroupAgentMember, type GroupAgents } from "../domain/groupAgents"
import type { Reader } from "./encryptedRows"

/** グループを外部のエージェントに使わせる設定と許可の、DB の読み書き（#428 の design D2・D3） */

/** 設定と、今いるメンバーの全員の許可。グループがなければ null */
export async function readGroupAgents(executor: Reader, groupId: string): Promise<GroupAgents | null> {
  return (await readGroupAgentsByGroup(executor, [groupId])).get(groupId) ?? null
}

/** グループごとの、設定と今いるメンバーの全員の許可。食い違わないように 1 つの文で読む。ないグループは入らない */
export async function readGroupAgentsByGroup(
  executor: Reader,
  groupIds: readonly string[]
): Promise<ReadonlyMap<string, GroupAgents>> {
  if (groupIds.length === 0) return new Map()
  const rows = await executor
    .select({
      groupId: groups.id,
      migratedAt: groups.migratedAt,
      requestedAt: groups.agentsRequestedAt,
      deleteAllowedAt: groups.agentsDeleteAllowedAt,
      userId: groupMembers.userId,
      role: groupMembers.role,
      allowedAt: groupMembers.agentsAllowedAt,
    })
    .from(groups)
    .leftJoin(groupMembers, eq(groupMembers.groupId, groups.id))
    .where(inArray(groups.id, [...groupIds]))
    .orderBy(asc(groupMembers.userId))
  const byGroup = new Map<string, GroupAgents & { members: GroupAgentMember[] }>()
  for (const { groupId, migratedAt, requestedAt, deleteAllowedAt, userId, role, allowedAt } of rows) {
    const agents = byGroup.get(groupId) ?? { migratedAt, requestedAt, deleteAllowedAt, members: [] }
    if (userId !== null) agents.members.push({ userId, isOwner: role === "owner", allowedAt })
    byGroup.set(groupId, agents)
  }
  return byGroup
}

/** 設定と許可のうち、替わったところだけを書く。グループの行を FOR UPDATE でロックし、お知らせを入れた後に呼ぶ */
export async function writeGroupAgents(
  tx: DbTransaction,
  groupId: string,
  before: GroupAgents,
  after: GroupAgents
): Promise<void> {
  if (before.requestedAt !== after.requestedAt || before.deleteAllowedAt !== after.deleteAllowedAt) {
    await tx
      .update(groups)
      .set({ agentsRequestedAt: after.requestedAt, agentsDeleteAllowedAt: after.deleteAllowedAt })
      .where(eq(groups.id, groupId))
  }
  const previous = new Map(before.members.map((member) => [member.userId, member.allowedAt]))
  for (const { userId, allowedAt } of after.members) {
    if (previous.get(userId) === allowedAt) continue
    await tx
      .update(groupMembers)
      .set({ agentsAllowedAt: allowedAt })
      .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, userId)))
  }
}

/**
 * 人が抜ける（外される・退会する）ときに、使えるかが変わるなら、残る人に知らせる。
 * グループの行を FOR UPDATE でロックした後、メンバーの行を消す前に呼ぶ。許可は、メンバーの行と一緒に消える
 */
export async function noticeAgentsOnLeave(
  tx: DbTransaction,
  notices: NoticeWriter,
  { groupId, leavingId, actorId }: { groupId: string; leavingId: string; actorId: string },
  now: Date
): Promise<void> {
  const before = await readGroupAgents(tx, groupId)
  if (!before) return
  for (const { kind, userIds } of planAgentsNotices(before, withoutMember(before, leavingId), actorId)) {
    await notices.add(userIds, { kind, groupId }, now)
  }
}

/** groupIds のうち、オンのままで、この人がまだ許可していないグループ（許可の求めが済んでいないもの） */
export async function findUnansweredAgentGroupIds(
  executor: Reader,
  userId: string,
  groupIds: readonly string[]
): Promise<ReadonlySet<string>> {
  if (groupIds.length === 0) return new Set()
  const rows = await executor
    .select({ groupId: groups.id })
    .from(groupMembers)
    .innerJoin(groups, eq(groups.id, groupMembers.groupId))
    .where(
      and(
        eq(groupMembers.userId, userId),
        inArray(groups.id, [...groupIds]),
        isNotNull(groups.agentsRequestedAt),
        isNull(groupMembers.agentsAllowedAt)
      )
    )
  return new Set(rows.map((row) => row.groupId))
}
