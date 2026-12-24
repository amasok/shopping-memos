import { TRPCError } from "@trpc/server"
import { router, protectedProcedure } from "../server"
import { assertExpectedUser } from "../middleware/expectedUser"
import { rateLimit } from "../middleware/rateLimit"
import { withClientErrors } from "./e2eeErrors"
import { canStartGroupEncryption } from "@/infrastructure/env/switches"
import { policies } from "@/infrastructure/rate-limit/policies"
import {
  createGroupSchema,
  updateGroupSchema,
  deleteGroupSchema,
  regenerateInviteCodeSchema,
  setInviteEnabledSchema,
  joinByInviteCodeSchema,
  removeMemberSchema,
  getGroupMembersQuerySchema,
  updateProfileSchema,
} from "@/shared/schemas"
import { groupRepository } from "@/modules/identity/infrastructure/repositories/DrizzleGroupRepository"
import { userProfileRepository } from "@/modules/identity/infrastructure/repositories/DrizzleUserProfileRepository"
import { EncryptedGroupService } from "@/modules/identity/application/services/EncryptedGroupService"
import { GroupNameRejectedError, GroupOwnerRemovalError } from "@/modules/identity/domain/errors"
import {
  INVITE_CODE_ATTEMPT_WINDOW_MS,
  INVITE_CODE_MAX_ATTEMPTS,
  isInviteCodeExpired,
} from "@/modules/identity/domain/entities/InviteCode"

/** 招待コードで参加できないときの共通メッセージ */
const INVALID_INVITE_CODE_MESSAGE =
  "招待コードが無効か、有効期限が切れています。グループの管理者に確認してください"

const encryptedGroupService = new EncryptedGroupService({
  repository: groupRepository,
  // groupKeys.start と同じスイッチ（#300 の design.md の D8）
  canStart: () => canStartGroupEncryption(),
})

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

  /** グループを作成。encryption があれば、最初から切り替え済みのグループにする（#300） */
  createGroup: protectedProcedure
    .input(createGroupSchema)
    .mutation(async ({ input, ctx }) => {
      if (input.encryption) {
        assertExpectedUser(ctx, input.encryption)
        return withClientErrors(encryptedGroupService.create(ctx.userId, input.name, input.encryption))
      }
      const group = await groupRepository.createWithOwner({
        id: crypto.randomUUID(),
        name: input.name,
        ownerId: ctx.userId,
      })

      return group
    }),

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

      try {
        return await groupRepository.update(input)
      } catch (error) {
        // 切り替え済みのグループへの平文の名前など（#300）
        if (error instanceof GroupNameRejectedError) throw new TRPCError({ code: "CONFLICT", message: error.reason })
        throw error
      }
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

      await withClientErrors(groupRepository.delete(input.id, { confirmDataLoss: input.confirmDataLoss }))
      return { success: true }
    }),

  /** 招待コードを再生成 */
  regenerateInviteCode: protectedProcedure
    .input(regenerateInviteCodeSchema)
    .mutation(async ({ input, ctx }) => {
      // オーナーのみ再生成可能
      const isOwner = await groupRepository.isOwner(input.groupId, ctx.userId)
      if (!isOwner) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "招待コードの再生成はオーナーのみ可能です",
        })
      }

      // 招待が無効化されている場合は再生成不可
      const group = await groupRepository.findById(input.groupId)
      if (group && !group.inviteEnabled) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "招待が一時停止中のため、コードを再生成できません",
        })
      }

      return groupRepository.regenerateInviteCode(input.groupId)
    }),

  /** 招待の有効/無効を切り替え */
  setInviteEnabled: protectedProcedure
    .input(setInviteEnabledSchema)
    .mutation(async ({ input, ctx }) => {
      // オーナーのみ変更可能
      const isOwner = await groupRepository.isOwner(input.groupId, ctx.userId)
      if (!isOwner) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "招待設定の変更はオーナーのみ可能です",
        })
      }

      return groupRepository.setInviteEnabled(input.groupId, input.enabled)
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

  /** 招待コードでグループに参加 */
  joinByInviteCode: protectedProcedure
    // 送信元 IP ごとの回数（#239）。ユーザー単位の試行の記録より前に確かめる
    .use(rateLimit(policies.joinByInviteCode, "ip"))
    .input(joinByInviteCodeSchema)
    .mutation(async ({ input, ctx }) => {
      // 総当たり対策: 成否にかかわらず試行を記録し、上限を超えたら拒否する
      const attempts = await groupRepository.recordInviteCodeAttempt(
        ctx.userId,
        INVITE_CODE_ATTEMPT_WINDOW_MS
      )
      if (attempts > INVITE_CODE_MAX_ATTEMPTS) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "試行回数が上限に達しました。しばらくしてからお試しください",
        })
      }

      // 招待コードでグループを検索
      const group = await groupRepository.findByInviteCode(input.inviteCode)

      // 見つからない・招待無効・期限切れは同じエラーにする（#107）。
      // 区別できるとコードの存在有無を判定する手がかりになるため。
      // オーナーにはグループ詳細の一時停止・期限切れ表示で案内する
      if (!group || !group.inviteEnabled || isInviteCodeExpired(group.inviteCodeExpiresAt)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: INVALID_INVITE_CODE_MESSAGE,
        })
      }

      // 既にメンバーか確認
      const isMember = await groupRepository.isMember(group.id, ctx.userId)
      if (isMember) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "既にこのグループのメンバーです",
        })
      }

      // メンバーとして追加。切り替えの始まったグループには、コードでは入れない（#300。鍵のないメンバーができるため）
      const joined = await groupRepository.addMemberToPlainGroup({
        id: crypto.randomUUID(),
        groupId: group.id,
        userId: ctx.userId,
        role: "member",
      })
      if (!joined) throw new TRPCError({ code: "BAD_REQUEST", message: INVALID_INVITE_CODE_MESSAGE })

      return group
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

      try {
        await withClientErrors(groupRepository.removeMember(input.groupId, input.userId, ctx.userId))
      } catch (error) {
        if (error instanceof GroupOwnerRemovalError) throw new TRPCError({ code: "BAD_REQUEST", message: error.message })
        throw error
      }
      return { success: true }
    }),
})
