import { z } from "./z"
import { TEXT_BYTE_LIMITS, bytes32Schema, expectedUserIdSchema, isWithinEncryptedTextLimit, parseE1Envelope } from "./e2ee"
import { groupKeyIdSchema, selfWrapSchema } from "./groupKeys"
import { TEXT_LIMITS } from "./limits"

// グループ役割
export const groupRoleSchema = z.enum(["owner", "member"])

export type GroupRole = z.infer<typeof groupRoleSchema>

/**
 * グループの名前。平文は今までどおり文字数、暗号文（`e1.`。#300）は本体のバイト数で上限を見る。
 * 今のグループの鍵の値か・平文を書いてよいかは、グループの状態を読む側（DrizzleGroupRepository.update）で確かめる
 */
const groupNameSchema = z
  .string()
  .min(1, "名前は必須です")
  .refine(
    (name) =>
      name.length <= TEXT_LIMITS.groupName ||
      (parseE1Envelope(name) !== null && isWithinEncryptedTextLimit(name, TEXT_BYTE_LIMITS.groupName)),
    { message: `名前は${TEXT_LIMITS.groupName}文字以内です` }
  )

/** 最初から切り替え済みのグループを作るときの鍵（#300。design-migration.md の「新しいグループ」） */
const newGroupEncryptionSchema = z
  .object({
    /** グループの ID は暗号文の追加データに要るので、端末が決める */
    groupId: z.string().uuid(),
    /** 登録した秘密鍵から導いた、本人の値。ログ・エラーに出さない */
    identityProof: bytes32Schema,
    keyId: groupKeyIdSchema,
    /** SHA-256（通行の値） */
    accessHash: bytes32Schema,
    self: selfWrapSchema,
    expectedUserId: expectedUserIdSchema,
  })
  .strict()

export type NewGroupEncryption = z.infer<typeof newGroupEncryptionSchema>

// グループ作成
export const createGroupSchema = z
  .object({ name: groupNameSchema, encryption: newGroupEncryptionSchema.optional() })
  .refine(
    ({ name, encryption }) => {
      const envelope = parseE1Envelope(name)
      if (!encryption) return envelope === null
      return envelope?.scope === "group" && envelope.keyId === encryption.keyId
    },
    { path: ["name"], message: "名前は、グループの鍵に合う値だけを受け付けます" }
  )

export type CreateGroupInput = z.infer<typeof createGroupSchema>

// グループ更新
export const updateGroupSchema = z.object({
  id: z.string().uuid(),
  name: groupNameSchema.optional(),
})

export type UpdateGroupInput = z.infer<typeof updateGroupSchema>

// グループ削除
export const deleteGroupSchema = z.object({
  id: z.string().uuid(),
  /** 鍵待ちのオーナーが、読めなくなるものがあると確かめた（#300。E2EE_GROUP_DELETE_LOSES_DATA の後に送る） */
  confirmDataLoss: z.boolean().default(false),
})

export type DeleteGroupInput = z.infer<typeof deleteGroupSchema>

// 招待コード再生成
export const regenerateInviteCodeSchema = z.object({
  groupId: z.string().uuid(),
})

export type RegenerateInviteCodeInput = z.infer<typeof regenerateInviteCodeSchema>

// 招待コードでグループに参加
export const joinByInviteCodeSchema = z.object({
  inviteCode: z
    .string()
    .trim()
    .min(6, "招待コードは6〜8文字です")
    .max(8, "招待コードは6〜8文字です"),
})

export type JoinByInviteCodeInput = z.infer<typeof joinByInviteCodeSchema>

// 招待の有効/無効切り替え
export const setInviteEnabledSchema = z.object({
  groupId: z.string().uuid(),
  enabled: z.boolean(),
})

export type SetInviteEnabledInput = z.infer<typeof setInviteEnabledSchema>

// メンバー削除
export const removeMemberSchema = z.object({
  groupId: z.string().uuid(),
  userId: z.string().uuid(),
})

export type RemoveMemberInput = z.infer<typeof removeMemberSchema>

// グループ取得クエリ
export const getGroupsQuerySchema = z.object({
  // ユーザーが所属するグループを取得（userIdはctxから取得）
})

export type GetGroupsQuery = z.infer<typeof getGroupsQuerySchema>

// グループメンバー取得クエリ
export const getGroupMembersQuerySchema = z.object({
  groupId: z.string().uuid(),
})

export type GetGroupMembersQuery = z.infer<typeof getGroupMembersQuerySchema>
