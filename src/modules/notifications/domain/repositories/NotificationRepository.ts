import type { AgentActivity } from "../agentActivity"
import type { NotificationKind } from "../notificationKinds"

/** 何についてのお知らせか。グループに関わらない種類では、groupId は空文字 */
export interface NoticeSubject {
  kind: NotificationKind
  groupId: string
}

export interface StoredNotice extends NoticeSubject {
  id: string
  /** 外部のエージェントの操作の件数。ほかの種類と、数を持たない前の行では null */
  itemCount: number | null
  /** グループの商品への操作の、人ごとの内訳。ほかの種類と、読めない行では null */
  activities: AgentActivity[] | null
  createdAt: Date
  readAt: Date | null
}

export interface NotificationRepository {
  /** 新しい順。知らない種類の行は入らない */
  listLatest(userId: string, limit: number): Promise<StoredNotice[]>
  /** まだ見ていないもの。新しい順。知らない種類の行は入らない */
  listUnread(userId: string, limit: number): Promise<NoticeSubject[]>
  /** 本人の行で、createdAt が同じものだけを見たことにし、件数を返す */
  markRead(userId: string, seen: readonly { id: string; createdAt: Date }[], now: Date): Promise<number>
}
