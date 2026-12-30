import type { Group, GroupWithMemberCount, CreateGroupInput, UpdateGroupInput } from "../entities/Group"
import type { GroupMemberWithUser } from "../entities/GroupMember"
import type { LockedGroup } from "@/modules/e2ee/domain/repositories/GroupKeyRepository"

/**
 * グループリポジトリインターフェース
 */
export interface GroupRepository {
  // === グループ ===

  /**
   * 端末が決めた ID で、グループとオーナーを作り、ロックしたまま work を流す（鍵を入れる。#300）。work が投げたら、何も残らない。
   * ID がすでに自分のグループのものなら、作らずに created を false にして work を流す（送り直しかどうかは work が確かめる）。
   * 自分がメンバーでないグループのものなら null
   */
  createEncrypted(
    input: CreateGroupInput,
    work: (locked: LockedGroup, created: boolean) => Promise<void>
  ): Promise<Group | null>

  /** ユーザーが所属するグループ一覧を取得（メンバー数付き） */
  findByUserId(userId: string): Promise<GroupWithMemberCount[]>

  /** グループを更新。グループの状態に合わない値の名前は GroupNameRejectedError（#300） */
  update(input: UpdateGroupInput): Promise<Group>

  /** グループを削除。オーナーが鍵待ちの暗号化したグループは、confirmDataLoss がなければ E2eeError（#300） */
  delete(id: string, options?: { confirmDataLoss: boolean }): Promise<void>

  // === メンバー ===

  /**
   * メンバーを外す（いなければ何もしない）。切り替えの始まったグループでは、その人の包み・申し込み・招待と有効な QR も消し、
   * 鍵の入れ替えを待つ。鍵を持つ最後の人で、ほかにメンバーがいれば E2eeError（#300）。
   * 実際に外れたときだけ、外された人にお知らせを残す（#376）
   * @param removedBy 外した人。本人（自分で抜けた）なら、お知らせは残さない
   */
  removeMember(groupId: string, userId: string, removedBy: string): Promise<void>

  /** グループメンバー一覧を取得（ユーザー情報付き） */
  findMembers(groupId: string): Promise<GroupMemberWithUser[]>

  /** ユーザーがグループに所属しているか確認 */
  isMember(groupId: string, userId: string): Promise<boolean>

  /** ユーザーがグループのオーナーか確認 */
  isOwner(groupId: string, userId: string): Promise<boolean>
}
