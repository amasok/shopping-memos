import type { Notice } from "@/modules/notifications/domain/notificationKinds"
import type { GroupAgents } from "../groupAgents"
import type { GroupKeyWrap, LockedGroup } from "./GroupKeyRepository"

/** オーナーに見せる、有効なメールの招待 */
export interface EmailInviteView {
  id: string
  email: string
  expiresAt: Date
}

/** 招待された本人に見せる招待。グループの名前と ID は入れない */
export interface ReceivedInviteView {
  id: string
  inviterName: string | null
  expiresAt: Date
  /** 参加を申し込んで、承認を待っている */
  requested: boolean
  /** 外部のエージェントを使うグループか（#428）。参加の前に、渡るものを見せる */
  agentsOn: boolean
}

export type JoinRequestKind = "join" | "rekey"

/** 承認する人に見せる申し込み */
export interface ApprovableRequest {
  userId: string
  kind: JoinRequestKind
  publicKey: string
  requestedAt: Date
  name: string | null
  email: string
  /** 承認すると、この人が許可するまで、外部のエージェントから使えなくなる（#428） */
  stopsAgents: boolean
}

export interface JoinRequest {
  userId: string
  kind: JoinRequestKind
  publicKey: string
  requestedAt: Date
  /** 申し込んだときに、外部のエージェントを使うグループだと見せたか（#428） */
  agentsAcknowledged: boolean
}

export interface QrInvite {
  keyId: string
  wrapped: string
  createdBy: string
}

/** 鎖の 1 段（QR で参加する人が、前の版の鍵で書いたグループの名前も読めるように返す） */
export interface ChainKey {
  keyId: string
  version: number
  previousWrapped: string | null
}

/** グループの行をロックした状態での、招待と申し込みの読み書き */
export interface LockedInviteGroup extends LockedGroup {
  /** グループの名前（`e1.g` の値。切り替え中は平文のこともある） */
  readonly name: string
  /**
   * 出来事と同じトランザクションで、お知らせを入れる（#376）。招待・申し込みの行を書く前に呼ぶ
   * （退会の実行と、同じ順にロックするため）
   */
  addNotice(userIds: readonly string[], notice: Notice, now: Date): Promise<void>
  /**
   * そのアドレスの利用者に、招待のお知らせを入れる。いなければ何も起きず、それは呼び出し側に分からない。
   * このグループに、有効な参加の申し込みがもうある人には入れない
   */
  addInviteNotice(emailHash: string, now: Date): Promise<void>
  /** 鍵を持つ今のメンバー */
  keyHolderIds(): Promise<string[]>
  /** 有効な招待に、有効な参加の申し込みをしている人。なければ null */
  findJoinRequesterByInvite(inviteId: string, now: Date): Promise<string | null>
  isOwner(userId: string): Promise<boolean>
  hasMemberWithEmail(emailHash: string): Promise<boolean>
  /** 有効な招待の数（emailHash あてのものを除く） */
  countOtherInvites(emailHash: string, now: Date): Promise<number>
  /** 招待を作る。同じアドレスあてのものがあれば、期限を延ばす */
  saveInvite(invite: { email: string; emailHash: string; createdBy: string; expiresAt: Date }): Promise<{ id: string }>
  /** その利用者のアドレスあての、有効な招待か */
  isInvited(inviteId: string, userId: string, now: Date): Promise<boolean>
  /** 招待と、対になる参加の申し込みを消す。なければ false */
  deleteInvite(inviteId: string): Promise<boolean>
  /** その利用者のアドレスあての招待と、本人の申し込みを消す */
  clearInvitesAndRequests(userId: string): Promise<void>
  saveRequest(request: JoinRequest): Promise<void>
  deleteRequest(userId: string): Promise<void>
  /** approverId が承認できる、applicantId の申し込み（条件は、同期が返す件数と同じ） */
  findApprovable(
    approverId: string,
    applicantId: string,
    now: Date
  ): Promise<Pick<JoinRequest, "kind" | "publicKey" | "agentsAcknowledged"> | null>
  /** メンバーに加え、「暗号化したグループに入った」印を付ける。agentsAllowedAt は、外部のエージェントの許可（#428） */
  addMember(userId: string, joined: { now: Date; agentsAllowedAt: Date | null }): Promise<void>
  /** 外部のエージェントの設定と、今いるメンバーの許可（#428） */
  agents(): Promise<GroupAgents>
  /** before から替わった設定と許可を書く */
  saveAgents(before: GroupAgents, after: GroupAgents): Promise<void>
  /** 残っている申し込みの、「エージェントを使うグループだと見せた」印を消す */
  clearAgentsAcknowledgements(): Promise<void>
  /** 今ある包みを置き換える */
  putWrap(keyId: string, wrap: GroupKeyWrap): Promise<void>
  /** グループの QR を、この 1 つに替える。照合の値のハッシュが重なっていたら false */
  replaceQr(qr: QrInvite & { id: string; lookupHash: string; expiresAt: Date }): Promise<boolean>
  /** QR を消す（作った人かオーナーだけ） */
  deleteQr(qrId: string, userId: string): Promise<void>
  /** 期限内の QR */
  findQr(lookupHash: string, now: Date): Promise<QrInvite | null>
  chainKeys(): Promise<ChainKey[]>
}

export interface InviteLockOptions {
  /** この人がメンバーでなければ、だれの鍵の組もロックせずに断る */
  member?: string
  /** 先にロックする鍵の組（ID の順に取る） */
  keySets?: readonly string[]
  group: "update" | "share"
}

export interface GroupInviteRepository {
  /** ある利用者あての招待のグループ（ロックしない。ロックの後に確かめ直す） */
  findInviteGroupId(inviteId: string, userId: string): Promise<string | null>
  /** QR のグループ（ロックしない。ロックの後に確かめ直す） */
  findQrGroupId(lookupHash: string): Promise<string | null>
  /** 有効な招待の一覧。オーナーでなければ null */
  listInvites(ownerId: string, groupId: string, now: Date): Promise<EmailInviteView[] | null>
  listReceivedInvites(userId: string, now: Date): Promise<ReceivedInviteView[]>
  /** 自分が承認できる申し込み（条件は、同期が返す件数と同じ） */
  listApprovableRequests(userId: string, groupId: string, now: Date): Promise<ApprovableRequest[]>
  /** 外部のエージェントの設定と許可（ロックしない）。グループがなければ null */
  findAgents(groupId: string): Promise<GroupAgents | null>
  /**
   * 「鍵の組（ID の順）→ グループの行」の順にロックして work を流す。グループがないか、member がメンバーでなければ、
   * work を呼ばずに null
   */
  withInviteLock<T>(
    groupId: string,
    options: InviteLockOptions,
    work: (locked: LockedInviteGroup) => Promise<T>
  ): Promise<{ result: T } | null>
}
