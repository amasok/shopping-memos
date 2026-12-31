import { TRPCError } from "@trpc/server"
import { router, protectedProcedure } from "../server"
import {
  createGroupSchema,
  updateGroupSchema,
  deleteGroupSchema,
  removeMemberSchema,
  getGroupMembersQuerySchema,
  updateProfileSchema,
} from "@/shared/schemas"
import { groupRepository } from "@/modules/identity/infrastructure/repositories/DrizzleGroupRepository"
import { userProfileRepository } from "@/modules/identity/infrastructure/repositories/DrizzleUserProfileRepository"
import { EncryptedGroupService } from "@/modules/identity/application/services/EncryptedGroupService"

const encryptedGroupService = new EncryptedGroupService({ repository: groupRepository })

/**
 * Identity コンテキストのルーター
 * 認証・認可・グループ管理
 */
export const identityRouter = router({
  // === プロフィール（#61 A4） ===

  /**
   * 自分の表示名を保存する。入力は name だけで、変えるのは ctx.userId の行だけ（他人の表示名は変えられない）
   */
  updateProfile: protectedProcedure.input(updateProfileSchema).mutation(async ({ ctx, input }) => {
    const saved = await userProfileRepository.updateDisplayName(ctx.userId, input.name)
    if (!saved) throw new TRPCError({ code: "NOT_FOUND", message: "ユーザーが見つかりません" })
    return saved
  }),

  // === グループ ===

  /** ユーザーが所属するグループ一覧を取得 */
  getGroups: protectedProcedure.query(async ({ ctx }) => {
    return groupRepository.findByUserId(ctx.userId)
  }),

  /** グループを、最初から暗号化して作る（#300）。鍵の付いていない前の版の要求は、入力の誤りとして断る（#438） */
  createGroup: protectedProcedure
    .input(createGroupSchema)
    .mutation(({ input, ctx }) => encryptedGroupService.create(ctx.userId, input.name, input.encryption)),

  /** グループを更新 */
  updateGroup: protectedProcedure
    .input(updateGroupSchema)
    .mutation(async ({ input, ctx }) => {
      // オーナーのみ更新可能
      const isOwner = await groupRepository.isOwner(input.id, ctx.userId)
      if (!isOwner) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "グループの更新はオーナーのみ可能です",
        })
      }

      return groupRepository.update(input)
    }),

  /** グループを削除 */
  deleteGroup: protectedProcedure
    .input(deleteGroupSchema)
    .mutation(async ({ input, ctx }) => {
      // オーナーのみ削除可能
      const isOwner = await groupRepository.isOwner(input.id, ctx.userId)
      if (!isOwner) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "グループの削除はオーナーのみ可能です",
        })
      }

      await groupRepository.delete(input.id, { confirmDataLoss: input.confirmDataLoss })
      return { success: true }
    }),

  // === メンバー ===

  /** グループメンバー一覧を取得 */
  getGroupMembers: protectedProcedure
    .input(getGroupMembersQuerySchema)
    .query(async ({ input, ctx }) => {
      // メンバーのみ閲覧可能
      const isMember = await groupRepository.isMember(input.groupId, ctx.userId)
      if (!isMember) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "グループのメンバーのみ閲覧可能です",
        })
      }

      return groupRepository.findMembers(input.groupId)
    }),

  /** メンバーを削除 */
  removeMember: protectedProcedure
    .input(removeMemberSchema)
    .mutation(async ({ input, ctx }) => {
      // オーナーのみ他のメンバーを削除可能
      // または自分自身を削除可能（脱退）
      const isOwner = await groupRepository.isOwner(input.groupId, ctx.userId)
      const isSelf = input.userId === ctx.userId

      if (!isOwner && !isSelf) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "メンバーの削除はオーナーのみ可能です",
        })
      }

      // オーナー自身の削除は不可
      const isTargetOwner = await groupRepository.isOwner(input.groupId, input.userId)
      if (isTargetOwner) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "オーナーは削除できません。グループを削除してください。",
        })
      }

      await groupRepository.removeMember(input.groupId, input.userId, ctx.userId)
      return { success: true }
    }),
})
