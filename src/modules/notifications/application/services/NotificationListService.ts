import type { AgentActivity } from "../../domain/agentActivity"
import { needsAction, type ActionNotificationKind, type NotificationKind } from "../../domain/notificationKinds"
import type { NotificationRepository, NoticeSubject } from "../../domain/repositories/NotificationRepository"

/** 数えるまだ見ていないお知らせの上限。見ていない行は、種類とグループの組で 1 つだけなので、ふつうは届かない */
const MAX_UNREAD = 500

export interface NoticeView {
  id: string
  kind: NotificationKind
  /** グループに関わらない種類と、グループの ID を知らせない種類では null */
  groupId: string | null
  /** 外部のエージェントの操作の件数。ほかの種類と、数を持たない前の行では null */
  itemCount: number | null
  /** グループの商品への、エージェントの操作の、人ごとの内訳（#428）。消した商品の名前は、端末がグループの鍵で開く */
  activities: AgentActivity[] | null
  createdAt: Date
  readAt: Date | null
  /** 本人の対応が要る種類で、もう対応できるものがない */
  isDone: boolean
}

/** 本人が今も対応できるものがあるか。ほかのコンテキストの読み取りなので、呼び出し側（ルーター）が渡す */
export interface PendingActions {
  /** 自分が承認できる申し込みのあるグループと、その種類 */
  requests(userId: string, groupIds: readonly string[], now: Date): Promise<{ groupId: string; kind: "join" | "rekey" }[]>
  /** 有効で、まだ参加を申し込んでいない招待があるか */
  hasInvite(userId: string, now: Date): Promise<boolean>
  /** ほかの人の退会で、今も読めなくなりうるグループ */
  keyLossGroupIds(userId: string, groupIds: readonly string[]): Promise<ReadonlySet<string>>
  /** 外部のエージェントの設定がオンで、自分がまだ許可していないグループ（#428） */
  unansweredAgentGroupIds(userId: string, groupIds: readonly string[]): Promise<ReadonlySet<string>>
}

export class NotificationListService {
  constructor(private readonly deps: { repository: NotificationRepository; pending: PendingActions }) {}

  /** 新しい順の一覧と、まだ見ていない件数。件数は、対応が済んだものを除き、一覧に入らない古いものも数える */
  async list(userId: string, limit: number, now: Date): Promise<{ notices: NoticeView[]; unreadCount: number }> {
    const { repository } = this.deps
    const [latest, unread] = await Promise.all([
      repository.listLatest(userId, limit),
      repository.listUnread(userId, MAX_UNREAD),
    ])
    const isPending = await this.findPending(userId, [...latest, ...unread], now)
    const isDone = (subject: NoticeSubject) => needsAction(subject.kind) && !isPending(subject.kind, subject.groupId)
    return {
      notices: latest.map((notice) => ({ ...notice, groupId: notice.groupId || null, isDone: isDone(notice) })),
      unreadCount: unread.filter((notice) => !isDone(notice)).length,
    }
  }

  /** 対応が要るお知らせについて、今も対応できるものがあるかを、まとめて 1 回ずつ調べる */
  private async findPending(userId: string, subjects: readonly NoticeSubject[], now: Date) {
    const { pending } = this.deps
    const groupsOf = (...kinds: ActionNotificationKind[]) => [
      ...new Set(subjects.filter(({ kind }) => kinds.some((each) => each === kind)).map(({ groupId }) => groupId)),
    ]
    const hasInviteNotice = groupsOf("invite_received").length > 0
    const [requests, hasInvite, keyLossGroupIds, unansweredAgentGroupIds] = await Promise.all([
      pending.requests(userId, groupsOf("join_requested", "rekey_requested"), now),
      hasInviteNotice ? pending.hasInvite(userId, now) : false,
      pending.keyLossGroupIds(userId, groupsOf("group_key_loss")),
      pending.unansweredAgentGroupIds(userId, groupsOf("group_agents_requested")),
    ])
    const hasRequest = (groupId: string, kind: "join" | "rekey") =>
      requests.some((request) => request.groupId === groupId && request.kind === kind)
    return (kind: ActionNotificationKind, groupId: string): boolean => {
      switch (kind) {
        case "join_requested":
          return hasRequest(groupId, "join")
        case "rekey_requested":
          return hasRequest(groupId, "rekey")
        case "invite_received":
          return hasInvite
        case "group_key_loss":
          return keyLossGroupIds.has(groupId)
        case "group_agents_requested":
          return unansweredAgentGroupIds.has(groupId)
      }
    }
  }
}
