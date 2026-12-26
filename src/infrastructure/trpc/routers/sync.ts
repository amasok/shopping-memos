import { TRPCError } from "@trpc/server"
import { router, protectedProcedure } from "../server"
import { rateLimit } from "../middleware/rateLimit"
import { policies } from "@/infrastructure/rate-limit/policies"
import {
  SUPPORTED_SYNC_PROTOCOL_VERSIONS,
  syncPushInputSchema,
  syncPullInputSchema,
  syncMergeInputSchema,
  parseMergeData,
  type NotImportedRecordRef,
} from "@/shared/schemas/sync"
import { db } from "@/infrastructure/db/drizzle/client"
import { purgeAuthRecordsInBackground } from "@/modules/identity/infrastructure/authRecordPurge"
import { SEEN_INTERVAL_MS, recordUserSeen } from "@/modules/identity/infrastructure/repositories/userActivity"
import { ClientTooOldError } from "@/modules/sync/application/e2eeRules"
import { dataMergeService } from "@/modules/sync/application/services/DataMergeService"
import { syncPushService } from "@/modules/sync/application/services/SyncPushService"
import { syncPullService } from "@/modules/sync/application/services/SyncPullService"

/** 対応外の版を CLIENT_TOO_OLD で断る（利用者によらない） */
function assertSupportedVersion(protocolVersion: number): void {
  if (!SUPPORTED_SYNC_PROTOCOL_VERSIONS.includes(protocolVersion)) throw new ClientTooOldError()
}

/**
 * 最後に使った日時を記録する（1 日に 1 回まで。#299）。失敗しても同期は止めない。
 * 古い版も使っている人なので、版の確かめ（CLIENT_TOO_OLD）より先に呼ぶ。送る変更のある端末は push で断られて
 * pull まで進まないので、push でも呼ぶ
 */
function recordSyncSeen(userId: string): Promise<void> {
  return recordUserSeen(db, userId, new Date(), { minIntervalMs: SEEN_INTERVAL_MS })
}

/**
 * Sync コンテキストのルーター
 * クライアント-サーバー間のデータ同期
 */
export const syncRouter = router({
  /**
   * ローカルの操作をサーバーの実データに反映する（#62 O4）
   * - 操作ごとに認可・検証し、フィールド単位の LWW と削除優先で適用する
   * - opId で冪等（再送は duplicate）
   * - 対応外の protocolVersion と、暗号化したグループに入った利用者の版 3 は CLIENT_TOO_OLD（端末は同期を止め、キューを残す）
   */
  push: protectedProcedure
    .use(rateLimit(policies.syncPush, "user")) // #239
    .input(syncPushInputSchema)
    .mutation(async ({ input, ctx }) => {
      await recordSyncSeen(ctx.userId)
      assertSupportedVersion(input.protocolVersion)
      return syncPushService.push(ctx.userId, input.operations, input.protocolVersion)
    }),

  /**
   * 前回からの変更を、カーソルで少しずつ取る（#62 O5）
   * - 自分の個人データと所属グループのデータ（tombstone を含む）。1 回 500 行まで
   * - 対応外の protocolVersion は CLIENT_TOO_OLD
   */
  pull: protectedProcedure
    .input(syncPullInputSchema)
    .query(async ({ input, ctx }) => {
      await recordSyncSeen(ctx.userId)
      assertSupportedVersion(input.protocolVersion)
      // 期限を過ぎた認証の記録の掃除（#306）。応答と切り離し、失敗しても pull は止めない
      purgeAuthRecordsInBackground(db, new Date())
      return syncPullService.pull(ctx.userId, input.cursor, input.protocolVersion)
    }),

  /**
   * 初回ログイン時のローカルデータマージ
   * - ローカルデータをサーバーにアップロード
   * - IDの重複があればマッピングを返す
   * - サーバーの行は返さない（端末は取り込みの後の sync.pull で読む）
   * - 対応外の protocolVersion（省略は版 2 とみなす）は CLIENT_TOO_OLD
   */
  merge: protectedProcedure
    .use(rateLimit(policies.syncMerge, "user")) // #239
    .input(syncMergeInputSchema)
    .mutation(async ({ input, ctx }) => {
      assertSupportedVersion(input.protocolVersion)
      const { data } = input

      // 入力は Zod で検証・変換する（型キャストや ?? による補完はしない）
      // 形式が不正な要素は 1 件ずつスキップし、ほかのデータは取り込む
      const { data: validData, errors: validationErrors, skipped, requestIndexOf } = parseMergeData(data)
      const serviceResult = await dataMergeService.merge(ctx.userId, validData, undefined, input.protocolVersion)
      // トランザクション全体が失敗したときは何も取り込まれていない。
      // 完了扱いにせず、クライアントに再試行させる（#116）
      if (serviceResult.fatal) {
        console.error("Merge failed:", serviceResult.errors)
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "マージに失敗しました" })
      }
      const mergeResult = {
        ...serviceResult,
        success: serviceResult.success && validationErrors.length === 0,
        errors: [...validationErrors, ...serviceResult.errors],
      }
      // 取り込めなかった件数（#116）: 検証でスキップした件数（1 件につき 1 つのエラー）と、
      // レコード単位の失敗だけを数える。タグの関連付けのスキップや、取り込み済みの送り直しは数えない
      const notImportedCount = validationErrors.length + serviceResult.failedCount
      // 取り込めなかったレコードの、リクエストの中での位置（#144）。クライアントは、これでゲストの DB に残すものを決める
      const notImported: NotImportedRecordRef[] = [
        ...skipped,
        ...serviceResult.failedRecords.map(({ entity, index }) => ({
          entity,
          requestIndex: requestIndexOf[entity][index],
        })),
      ]

      if (!mergeResult.success && mergeResult.errors.length > 0) {
        console.error("Merge errors:", mergeResult.errors)
      }

      return {
        // ID を付け替えたタグ。クライアントは、後から送る分の tagIds をこれで付け替える
        idMappings: serviceResult.idMappings,
        mergeResult: {
          success: mergeResult.success,
          mergedCounts: mergeResult.mergedCounts,
          notImportedCount,
          notImported,
          alreadyMergedCount: serviceResult.alreadyMergedCount,
          errors: mergeResult.errors,
        },
      }
    }),
})
