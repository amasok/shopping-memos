import { TRPCError } from "@trpc/server"
import { router, protectedProcedure } from "../server"
import { assertExpectedUser } from "../middleware/expectedUser"
import { rateLimit } from "../middleware/rateLimit"
import { policies } from "@/infrastructure/rate-limit/policies"
import {
  CLIENT_TOO_OLD,
  SUPPORTED_SYNC_PROTOCOL_VERSIONS,
  syncPushInputSchema,
  syncPullInputSchema,
  syncMergeInputSchema,
  parseMergeData,
  type NotImportedRecordRef,
} from "@/shared/schemas/sync"
import { syncRepository } from "@/modules/sync/infrastructure/repositories/DrizzleSyncRepository"
import { db } from "@/infrastructure/db/drizzle/client"
import { DepartedUserError } from "@/infrastructure/db/errors"
import { purgeAuthRecordsInBackground } from "@/modules/identity/infrastructure/authRecordPurge"
import { SEEN_INTERVAL_MS, recordUserSeen } from "@/modules/identity/infrastructure/repositories/userActivity"
import { groupRepository } from "@/modules/identity/infrastructure/repositories/DrizzleGroupRepository"
import { readKeySet } from "@/modules/e2ee/infrastructure/DrizzleKeySetRepository"
import { ClientTooOldError, assertClientVersion } from "@/modules/sync/application/e2eeRules"
import { dataMergeService } from "@/modules/sync/application/services/DataMergeService"
import { syncPushService } from "@/modules/sync/application/services/SyncPushService"
import { InvalidCursorError, syncPullService } from "@/modules/sync/application/services/SyncPullService"

function clientTooOld(): TRPCError {
  return new TRPCError({ code: "PRECONDITION_FAILED", message: CLIENT_TOO_OLD })
}

/** 対応外の版を断る（利用者によらない） */
function assertSupportedVersion(protocolVersion: number): void {
  if (!SUPPORTED_SYNC_PROTOCOL_VERSIONS.includes(protocolVersion)) throw clientTooOld()
}

/**
 * 同期の処理のエラーを、端末が見分けられるエラーにする
 * - 暗号化を始めた利用者・暗号化したグループに入った利用者の古い版（ClientTooOldError。#299・#300）: CLIENT_TOO_OLD
 * - 退会の実行と重なった書き込み（DepartedUserError。#360）: UNAUTHORIZED（セッション切れと同じ扱いになる）
 */
async function withSyncErrors<T>(work: Promise<T>): Promise<T> {
  try {
    return await work
  } catch (error) {
    if (error instanceof ClientTooOldError) throw clientTooOld()
    if (error instanceof DepartedUserError) throw new TRPCError({ code: "UNAUTHORIZED", message: "ログインが必要です" })
    throw error
  }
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
   * - 対応外の protocolVersion と、暗号化を始めた利用者の版 2 以下は CLIENT_TOO_OLD（クライアントは強制更新に進む）
   */
  push: protectedProcedure
    .use(rateLimit(policies.syncPush, "user")) // #239
    .input(syncPushInputSchema)
    .mutation(async ({ input, ctx }) => {
      assertSupportedVersion(input.protocolVersion)
      assertExpectedUser(ctx, input)
      return withSyncErrors(syncPushService.push(ctx.userId, input.operations, input.protocolVersion))
    }),

  /**
   * 前回からの変更を、カーソルで少しずつ取る（#62 O5）
   * - 自分の個人データと所属グループのデータ（tombstone を含む）。1 回 500 行まで
   * - 対応外の protocolVersion は CLIENT_TOO_OLD
   */
  pull: protectedProcedure
    .input(syncPullInputSchema)
    .query(async ({ input, ctx }) => {
      assertSupportedVersion(input.protocolVersion)
      assertExpectedUser(ctx, input)
      // 最後に使った日時（1 日に 1 回まで。#299）。失敗しても pull は止めない
      await recordUserSeen(db, ctx.userId, new Date(), { minIntervalMs: SEEN_INTERVAL_MS })
      // 期限を過ぎた認証の記録の掃除（#306）。応答と切り離し、失敗しても pull は止めない
      purgeAuthRecordsInBackground(db, new Date())
      try {
        return await withSyncErrors(syncPullService.pull(ctx.userId, input.cursor, input.protocolVersion))
      } catch (error) {
        if (error instanceof InvalidCursorError) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error.message })
        }
        throw error
      }
    }),

  /**
   * 初回ログイン時のローカルデータマージ
   * - ローカルデータをサーバーにアップロード
   * - IDの重複があればマッピングを返す
   * - サーバーのデータを返す
   * - 対応外の protocolVersion（省略したら版 2）は CLIENT_TOO_OLD
   */
  merge: protectedProcedure
    .use(rateLimit(policies.syncMerge, "user")) // #239
    .input(syncMergeInputSchema)
    .mutation(async ({ input, ctx }) => {
      assertSupportedVersion(input.protocolVersion)
      assertExpectedUser(ctx, input)
      const { data } = input

      // 入力は Zod で検証・変換する（型キャストや ?? による補完はしない）
      // 形式が不正な要素は 1 件ずつスキップし、ほかのデータは取り込む
      const { data: validData, errors: validationErrors, skipped, requestIndexOf } = parseMergeData(data)
      const serviceResult = await withSyncErrors(dataMergeService.merge(ctx.userId, validData, undefined, input.protocolVersion))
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

      // ユーザーのグループを取得
      const userGroups = await groupRepository.findByUserId(ctx.userId)

      // サーバーデータを取得して返す
      const serverChanges = await syncRepository.getChangedEntities(
        userGroups.map((g) => g.id)
      )
      // `e1.` を知らない版に、暗号化したグループの行を返さない（#300）。取り込みで版を確かめた後に、所属するグループの
      // 切り替えが始まることがあるので、行を読んだ後の状態で確かめ直す（取り込んだ分は、更新の後の送り直しで重ならない。
      // ID を付け替えたタグだけは、対応が端末に届かないので重なりうるが、両方が同時に起きるのはごくまれ）
      await withSyncErrors(
        readKeySet(db, ctx.userId).then((keySet) => assertClientVersion(keySet, input.protocolVersion))
      )

      return {
        // ID を付け替えたタグ。クライアントは、後から送る分の tagIds をこれで付け替える
        idMappings: serviceResult.idMappings,
        serverData: {
          items: serverChanges.items,
          tags: serverChanges.tags,
          lists: serverChanges.lists,
          listItems: serverChanges.listItems,
          history: serverChanges.history,
          syncedAt: new Date(),
        },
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

  /**
   * 同期状態を取得
   * - 未同期操作数など
   */
  getStatus: protectedProcedure.query(async ({ ctx }) => {
    const pendingCount = await syncRepository.countPendingOperations(ctx.userId)

    return {
      pendingCount,
      lastSyncAt: null as Date | null, // TODO: 実装
    }
  }),
})
