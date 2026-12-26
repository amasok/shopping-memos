import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import type { GroupAgentsAccessInput, SetGroupAgentsDeleteInput } from "@/shared/schemas/groupAgents"
import {
  disabledAgents,
  enabledAgents,
  groupAgentsState,
  pendingMemberIds,
  planAgentsNotices,
  withAllowance,
  withMember,
  type GroupAgents,
  type GroupAgentsState,
} from "../../domain/groupAgents"
import type { GroupInviteRepository, LockedInviteGroup } from "../../domain/repositories/GroupInviteRepository"
import { requireGroupAccess } from "./groupKeyGuards"
import { E2eeError } from "./keySetGuards"

export interface GroupAgentsView {
  /** この環境で外部のエージェントを使えるか */
  serverOn: boolean
  /** 暗号化への切り替えが済んでいるか */
  encrypted: boolean
  isOwner: boolean
  state: GroupAgentsState
  allowedByMe: boolean
  deleteAllowed: boolean
  /** まだ許可していない人の数。オフなら 0 */
  pendingCount: number
  /** まだ許可していない人。オーナーでなければ null（急かす画面にしないため） */
  pendingUserIds: string[] | null
}

export interface GroupAgentsServiceDeps {
  repository: GroupInviteRepository
  /** 外部のエージェントを使える環境か。止める操作は、使えない環境でもできる */
  isServerOn: () => boolean
  now?: () => Date
}

/** 書く前に、使えるかの変化を知らせる（お知らせは、メンバーの行より先に入れる） */
async function addAgentsNotices(
  locked: LockedInviteGroup,
  before: GroupAgents,
  after: GroupAgents,
  actorId: string,
  now: Date
): Promise<void> {
  for (const { kind, userIds } of planAgentsNotices(before, after, actorId)) {
    await locked.addNotice(userIds, { kind, groupId: locked.group.id }, now)
  }
}

/**
 * メンバーに加える（招待の承認と QR）。エージェントを使うグループだと見せてあり、今もオンのときだけ、許可したことにする。
 * 許可の付かない人が加わると、その人が許可するまで使えなくなる
 */
export async function admitMember(
  locked: LockedInviteGroup,
  userId: string,
  { acknowledged, actorId, now }: { acknowledged: boolean; actorId: string; now: Date }
): Promise<void> {
  const before = await locked.agents()
  const allowedAt = acknowledged && before.requestedAt ? now : null
  await addAgentsNotices(locked, before, withMember(before, { userId, isOwner: false, allowedAt }), actorId, now)
  await locked.addMember(userId, { now, agentsAllowedAt: allowedAt })
}

/** グループの商品を外部のエージェントに使わせる設定と、メンバーの許可（#428 の design D3）。userId はログイン中の本人のもの */
export class GroupAgentsService {
  private readonly now: () => Date

  constructor(private readonly deps: GroupAgentsServiceDeps) {
    this.now = deps.now ?? (() => new Date())
  }

  async get(userId: string, groupId: string): Promise<GroupAgentsView> {
    const agents = await this.deps.repository.findAgents(groupId)
    const me = agents?.members.find((member) => member.userId === userId)
    if (!agents || !me) throw new E2eeError(E2EE_ERRORS.groupNotMember)
    const state = groupAgentsState(agents)
    const pending = state === "waiting" ? pendingMemberIds(agents) : []
    return {
      serverOn: this.deps.isServerOn(),
      encrypted: agents.migratedAt !== null,
      isOwner: me.isOwner,
      state,
      allowedByMe: state !== "off" && me.allowedAt !== null,
      deleteAllowed: state !== "off" && agents.deleteAllowedAt !== null,
      pendingCount: pending.length,
      pendingUserIds: me.isOwner ? pending : null,
    }
  }

  /** オンにする。オーナーは許可したことになり、ほかのメンバーには許可を求める。オンなら何も変えない */
  enable(userId: string, input: GroupAgentsAccessInput): Promise<void> {
    return this.withMember(userId, input.groupId, async (locked, before) => {
      this.requireOwner(before, userId)
      this.requireServer()
      await requireGroupAccess(locked, input)
      if (!before.migratedAt) throw new E2eeError(E2EE_ERRORS.groupNotMigrated)
      if (before.requestedAt) return
      const now = this.now()
      const after = enabledAgents(before, now)
      await addAgentsNotices(locked, before, after, userId, now)
      // オフの間に残った「オンだと見て申し込んだ」印は、前のオンの分なので消す
      await locked.clearAgentsAcknowledgements()
      await locked.saveAgents(before, after)
    })
  }

  /** 本人が許可する。取り消す手続きは置かない（止められるのは、オフにできるオーナーだけ） */
  allow(userId: string, input: GroupAgentsAccessInput): Promise<void> {
    return this.withMember(userId, input.groupId, async (locked, before) => {
      this.requireServer()
      await requireGroupAccess(locked, input)
      this.requireOn(before)
      if (!pendingMemberIds(before).includes(userId)) return
      const now = this.now()
      const after = withAllowance(before, userId, now)
      await addAgentsNotices(locked, before, after, userId, now)
      await locked.saveAgents(before, after)
    })
  }

  /** オフにし、全員の許可を消す。オフなら何も変えない */
  disable(userId: string, groupId: string): Promise<void> {
    return this.withMember(userId, groupId, async (locked, before) => {
      this.requireOwner(before, userId)
      if (!before.requestedAt) return
      const after = disabledAgents(before)
      await addAgentsNotices(locked, before, after, userId, this.now())
      await locked.saveAgents(before, after)
    })
  }

  /** 「削除も許す」を変える。オンにしたら、許可を待っている間でも、ほかのメンバーに知らせる */
  setDelete(userId: string, input: SetGroupAgentsDeleteInput): Promise<void> {
    return this.withMember(userId, input.groupId, async (locked, before) => {
      this.requireOwner(before, userId)
      if (input.allowed) {
        this.requireServer()
        await requireGroupAccess(locked, input)
      }
      this.requireOn(before)
      if ((before.deleteAllowedAt !== null) === input.allowed) return
      const now = this.now()
      if (input.allowed) {
        const others = locked.memberIds.filter((id) => id !== userId)
        await locked.addNotice(others, { kind: "group_agents_delete_enabled", groupId: locked.group.id }, now)
      }
      await locked.saveAgents(before, { ...before, deleteAllowedAt: input.allowed ? now : null })
    })
  }

  private requireServer(): void {
    if (!this.deps.isServerOn()) throw new E2eeError(E2EE_ERRORS.agentsServerOff)
  }

  private requireOwner(agents: GroupAgents, userId: string): void {
    if (!agents.members.some((member) => member.isOwner && member.userId === userId)) {
      throw new E2eeError(E2EE_ERRORS.groupNotOwner)
    }
  }

  private requireOn(agents: GroupAgents): void {
    if (!agents.requestedAt) throw new E2eeError(E2EE_ERRORS.groupAgentsOff)
  }

  /** グループがないか、メンバーでなければ、区別せずに断る */
  private async withMember(
    userId: string,
    groupId: string,
    work: (locked: LockedInviteGroup, agents: GroupAgents) => Promise<void>
  ): Promise<void> {
    const outcome = await this.deps.repository.withInviteLock(
      groupId,
      { member: userId, group: "update" },
      async (locked) => work(locked, await locked.agents())
    )
    if (!outcome) throw new E2eeError(E2EE_ERRORS.groupNotMember)
  }
}
