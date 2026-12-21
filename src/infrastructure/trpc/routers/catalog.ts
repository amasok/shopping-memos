import { router, protectedProcedure } from "../server"
import { getTagsQuerySchema } from "@/shared/schemas"
import { tagRepository } from "@/modules/catalog/infrastructure/repositories/DrizzleTagRepository"
import { verifyGroupMembership } from "../middleware/groupAuth"

/**
 * Catalog コンテキストのルーター
 *
 * 画面の読み書きは端末の DB と同期（sync.push・sync.pull）で行う（#62 O11）。
 * ここに残すのは、ゲストのデータの取り込みの前に、端末が自分のタグを読むための一覧だけ（#298 の D5）
 */
export const catalogRouter = router({
  /** タグ一覧を取得（並びは約束しない。並べるのは端末。catalog「端末のタグの一覧」） */
  getTags: protectedProcedure
    .input(getTagsQuerySchema)
    .query(async ({ input, ctx }) => {
      // グループ指定時はメンバーシップを検証
      await verifyGroupMembership(input.groupId, ctx.userId)

      return tagRepository.findMany({
        userId: ctx.userId,
        // null を undefined に変換（ドメイン層は null を受け付けない）
        groupId: input.groupId ?? undefined,
      })
    }),
})
