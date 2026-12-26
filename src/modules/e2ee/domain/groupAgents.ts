import type { GroupNotificationKind } from "@/modules/notifications/domain/notificationKinds"

/**
 * グループの商品を外部のエージェントに使わせる設定と、メンバーの許可（#428 の design D1）。
 * 使えるかは、どこにも覚えずに、ここの関数でそのつど決める
 */

export interface GroupAgentMember {
  userId: string
  isOwner: boolean
  /** この人が許可した時刻。まだなら null */
  allowedAt: Date | null
}

export interface GroupAgents {
  /** 暗号化への切り替えが済んだ時刻 */
  migratedAt: Date | null
  /** オーナーがオンにした時刻。null ならオフ */
  requestedAt: Date | null
  /** オーナーが削除も許した時刻 */
  deleteAllowedAt: Date | null
  /** 今いるメンバーの全員 */
  members: readonly GroupAgentMember[]
}

/** off: オフ / waiting: オンだが、まだ許可していない人がいる / usable: 使える */
export type GroupAgentsState = "off" | "waiting" | "usable"

export interface AgentsNotice {
  kind: Extract<
    GroupNotificationKind,
    "group_agents_requested" | "group_agents_enabled" | "group_agents_disabled" | "group_agents_delete_enabled"
  >
  userIds: string[]
}

/** まだ許可していないメンバー（設定がオンのときだけ意味を持つ） */
export function pendingMemberIds({ members }: Pick<GroupAgents, "members">): string[] {
  return members.filter((member) => member.allowedAt === null).map((member) => member.userId)
}

/** 使えるのは、切り替えが済み、オーナーがオンにし、今いるメンバーの全員が許可しているときだけ */
export function groupAgentsState(agents: GroupAgents): GroupAgentsState {
  if (!agents.migratedAt || !agents.requestedAt) return "off"
  return agents.members.length > 0 && pendingMemberIds(agents).length === 0 ? "usable" : "waiting"
}

/** オンにした後の姿。オーナーだけが許可したことになり、「削除も許す」はオフから始まる */
export function enabledAgents(agents: GroupAgents, now: Date): GroupAgents {
  return {
    ...agents,
    requestedAt: now,
    deleteAllowedAt: null,
    members: agents.members.map((member) => ({ ...member, allowedAt: member.isOwner ? now : null })),
  }
}

/** オフにした後の姿。全員の許可も「削除も許す」も消える */
export function disabledAgents(agents: GroupAgents): GroupAgents {
  return {
    ...agents,
    requestedAt: null,
    deleteAllowedAt: null,
    members: agents.members.map((member) => ({ ...member, allowedAt: null })),
  }
}

export function withAllowance(agents: GroupAgents, memberId: string, now: Date): GroupAgents {
  return {
    ...agents,
    members: agents.members.map((member) => (member.userId === memberId ? { ...member, allowedAt: now } : member)),
  }
}

export function withMember(agents: GroupAgents, member: GroupAgentMember): GroupAgents {
  return { ...agents, members: [...agents.members, member] }
}

export function withoutMember(agents: GroupAgents, memberId: string): GroupAgents {
  return { ...agents, members: agents.members.filter((member) => member.userId !== memberId) }
}

/**
 * 今の姿と、書いた後の姿を比べて、残すお知らせを決める。
 * - 使えるようになった・使えなくなった: 前も後もいるメンバーに。操作した人には出さない
 * - 許可の求め: オンになったときはまだの人の全員に、オンのグループに加わったときは、許可の付かないその人に。
 *   自分で QR を読んで加わった人にも出す
 */
export function planAgentsNotices(before: GroupAgents, after: GroupAgents, actorId: string): AgentsNotice[] {
  const [was, is] = [groupAgentsState(before), groupAgentsState(after)]
  const wasMember = new Set(before.members.map((member) => member.userId))
  const others = after.members.map(({ userId }) => userId).filter((id) => id !== actorId && wasMember.has(id))
  const asked = is === "waiting" ? pendingMemberIds(after).filter((id) => was === "off" || !wasMember.has(id)) : []

  const notices: AgentsNotice[] = []
  if (is === "usable" && was !== "usable") notices.push({ kind: "group_agents_enabled", userIds: others })
  if (is !== "usable" && was === "usable") notices.push({ kind: "group_agents_disabled", userIds: others })
  notices.push({ kind: "group_agents_requested", userIds: asked })
  return notices.filter(({ userIds }) => userIds.length > 0)
}
