import { TRPCError } from "@trpc/server"
import { db } from "@/infrastructure/db/drizzle/client"
import { notifyUserById } from "@/infrastructure/auth/notifyUserById"
import { toRateLimitKey } from "@/infrastructure/rate-limit/client-ip"
import { policies } from "@/infrastructure/rate-limit/policies"
import { KeyResetService } from "@/modules/e2ee/application/services/KeyResetService"
import { E2eeError } from "@/modules/e2ee/application/services/keySetGuards"
import { KeySetService } from "@/modules/e2ee/application/services/KeySetService"
import { MigrationService } from "@/modules/e2ee/application/services/MigrationService"
import { DrizzleKeySetRepository } from "@/modules/e2ee/infrastructure/DrizzleKeySetRepository"
import {
  E2EE_ERRORS,
  e2eeAddWrapInputSchema,
  e2eeCancelResetInputSchema,
  e2eeDeleteWrapInputSchema,
  e2eeExpectedUserInputSchema,
  e2eePendingRowsInputSchema,
  e2eeReencryptInputSchema,
  e2eeReplaceRecoveryInputSchema,
  e2eeRequestResetInputSchema,
  e2eeSetupInputSchema,
  type E2eeErrorCode,
} from "@/shared/schemas/e2ee"
import { assertExpectedUser } from "../middleware/expectedUser"
import { RATE_LIMITED_MESSAGE, rateLimit } from "../middleware/rateLimit"
import { freshSessionProcedure, protectedProcedure, router } from "../server"

const repository = new DrizzleKeySetRepository(db)
const keySetService = new KeySetService({
  repository,
  // 問題が出たときに、新しく暗号化を始める人だけを止めるスイッチ（design.md の D7「戻し方」）
  canStartEncryption: () => process.env.E2EE_START_ENCRYPTION !== "off",
})
const migrationService = new MigrationService({ repository })
const keyResetService = new KeyResetService({ repository })

const TRPC_CODES: Record<E2eeErrorCode, TRPCError["code"]> = {
  [E2EE_ERRORS.keysExist]: "CONFLICT",
  [E2EE_ERRORS.noKeys]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.keyOutdated]: "CONFLICT",
  [E2EE_ERRORS.authKeyInvalid]: "FORBIDDEN",
  [E2EE_ERRORS.wrapExists]: "CONFLICT",
  [E2EE_ERRORS.wrapNotFound]: "NOT_FOUND",
  [E2EE_ERRORS.passkeyNotFound]: "NOT_FOUND",
  [E2EE_ERRORS.startEncryptionOff]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.notStarted]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.migrationIncomplete]: "CONFLICT",
  [E2EE_ERRORS.resetNotRequested]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.resetTooEarly]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.resetExpired]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.resetCooldown]: "PRECONDITION_FAILED",
}

/** E2eeError を、符号だけを message に持つ TRPCError にする */
async function withClientErrors<T>(work: Promise<T>): Promise<T> {
  try {
    return await work
  } catch (error) {
    if (error instanceof E2eeError) throw new TRPCError({ code: TRPC_CODES[error.code], message: error.code })
    throw error
  }
}

/** 包みの追加と差し替えの 1 日の上限。サービスが authKey を確かめた後に呼ぶ */
function countWrapChange(ctx: { userId: string; clientIp?: string }) {
  return async () => {
    const counted = [
      [policies.e2eeWrapChangePerUser, ctx.userId],
      [policies.e2eeWrapChangePerIp, toRateLimitKey(ctx.clientIp ?? "unknown")],
    ] as const
    for (const [limiter, id] of counted) {
      if (!(await limiter.check(id)).ok) {
        throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: RATE_LIMITED_MESSAGE })
      }
    }
  }
}

const NOTICE_LABEL = "暗号化の鍵の通知"
const RESET_NOTICE_LABEL = "作り直しの通知"

/**
 * E2EE コンテキストのルーター（#299）。どれもログイン中の本人の鍵の組だけを扱う（利用者は ctx で決める。入力の expectedUserId は、
 * 画面とセッションの利用者が同じかを確かめるだけに使う）。
 * 入力の authKey は鍵を持つことの証しなので、ログ・エラーに出さない
 */
export const e2eeRouter = router({
  /** 自分の鍵の組と包み。準備の前は null */
  getKeySet: protectedProcedure.input(e2eeExpectedUserInputSchema).query(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return keySetService.getKeySet(ctx.userId)
  }),

  /** 鍵の準備。先に鍵の組があれば E2EE_KEYS_EXIST */
  setup: protectedProcedure
    .use(rateLimit(policies.e2eeSetup, "user"))
    .input(e2eeSetupInputSchema)
    .mutation(async ({ input, ctx }) => {
      const { generation, created } = await withClientErrors(keySetService.setup(ctx.userId, input))
      // 他人が先に鍵を作っても、本人が気づけるように知らせる（同じ準備の送り直しでは送らない）
      if (created) await notifyUserById(ctx.userId, NOTICE_LABEL, { kind: "e2ee-keys-created" })
      return { generation }
    }),

  /** パスキーの包みを足す（上書きはしない） */
  addWrap: protectedProcedure.input(e2eeAddWrapInputSchema).mutation(async ({ input, ctx }) => {
    await withClientErrors(keySetService.addPasskeyWrap(ctx.userId, input, countWrapChange(ctx)))
    await notifyUserById(ctx.userId, NOTICE_LABEL, { kind: "e2ee-passkey-added" })
  }),

  /** 復旧キーの包みを差し替える（前の包みは論理削除） */
  replaceRecovery: protectedProcedure.input(e2eeReplaceRecoveryInputSchema).mutation(async ({ input, ctx }) => {
    await withClientErrors(keySetService.replaceRecovery(ctx.userId, input, countWrapChange(ctx)))
    await notifyUserById(ctx.userId, NOTICE_LABEL, { kind: "e2ee-recovery-replaced" })
  }),

  /** パスキーの包みを論理削除する */
  deleteWrap: protectedProcedure.input(e2eeDeleteWrapInputSchema).mutation(async ({ input, ctx }) => {
    await withClientErrors(keySetService.deletePasskeyWrap(ctx.userId, input))
    await notifyUserById(ctx.userId, NOTICE_LABEL, { kind: "e2ee-passkey-removed" })
  }),

  /** 個人のデータの暗号化を始める（何度呼んでもよい） */
  startEncryption: protectedProcedure.input(e2eeExpectedUserInputSchema).mutation(({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    return withClientErrors(keySetService.startEncryption(ctx.userId))
  }),

  /** まだ平文の、自分の個人の行（論理削除された行も含む） */
  pendingRows: protectedProcedure
    .use(rateLimit(policies.e2eeMigration, "user"))
    .input(e2eePendingRowsInputSchema)
    .query(({ input, ctx }) => {
      assertExpectedUser(ctx, input)
      return withClientErrors(migrationService.pendingRows(ctx.userId, input.limit))
    }),

  /** 端末が暗号化した値で、平文の個人の行を書き換える。書けない行は飛ばして件数で返す */
  reencrypt: protectedProcedure
    .use(rateLimit(policies.e2eeMigration, "user"))
    .input(e2eeReencryptInputSchema)
    .mutation(({ input, ctx }) => {
      assertExpectedUser(ctx, input)
      return withClientErrors(migrationService.reencrypt(ctx.userId, input.rows))
    }),

  /** 平文の個人の行が 0 件なら移行済みにする。残っていれば E2EE_MIGRATION_INCOMPLETE */
  completeMigration: protectedProcedure
    .use(rateLimit(policies.e2eeMigration, "user"))
    .input(e2eeExpectedUserInputSchema)
    .mutation(({ input, ctx }) => {
      assertExpectedUser(ctx, input)
      return withClientErrors(migrationService.complete(ctx.userId))
    }),

  /** 個人のデータを消して作り直す申し込み（7 日後から 7 日の間だけ実行できる）。直近のログインが要る */
  requestReset: freshSessionProcedure
    .use(rateLimit(policies.e2eeReset, "user"))
    .input(e2eeRequestResetInputSchema)
    .mutation(async ({ input, ctx }) => {
      assertExpectedUser(ctx, input)
      const { created, ...request } = await withClientErrors(keyResetService.request(ctx.userId))
      if (created) {
        await notifyUserById(ctx.userId, RESET_NOTICE_LABEL, {
          kind: "e2ee-reset-requested",
          executeAfter: request.executeAfter,
        })
      }
      return request
    }),

  /** 作り直しの申し込みの取り消し。鍵を持つ人（authKey）だけ。回数では止めない */
  cancelReset: protectedProcedure.input(e2eeCancelResetInputSchema).mutation(async ({ input, ctx }) => {
    await withClientErrors(keyResetService.cancel(ctx.userId, input))
    await notifyUserById(ctx.userId, RESET_NOTICE_LABEL, { kind: "e2ee-reset-cancelled" })
  }),

  /** 作り直しの実行。個人のデータを消し、世代を 1 つ上げる。直近のログインが要る */
  executeReset: freshSessionProcedure
    .use(rateLimit(policies.e2eeReset, "user"))
    .input(e2eeExpectedUserInputSchema)
    .mutation(async ({ input, ctx }) => {
      // 別のタブで利用者が替わったのに気づいていない画面が、今の利用者のデータを消さないように
      assertExpectedUser(ctx, input)
      const result = await withClientErrors(keyResetService.execute(ctx.userId))
      await notifyUserById(ctx.userId, RESET_NOTICE_LABEL, { kind: "e2ee-reset-executed" })
      return result
    }),
})
