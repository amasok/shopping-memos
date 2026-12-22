import { TRPCError } from "@trpc/server"
import { db } from "@/infrastructure/db/drizzle/client"
import { notifyUserById } from "@/infrastructure/auth/notifyUserById"
import { policies } from "@/infrastructure/rate-limit/policies"
import { E2eeError, KeySetService } from "@/modules/e2ee/application/services/KeySetService"
import { DrizzleKeySetRepository } from "@/modules/e2ee/infrastructure/DrizzleKeySetRepository"
import {
  E2EE_ERRORS,
  e2eeAddWrapInputSchema,
  e2eeDeleteWrapInputSchema,
  e2eeReplaceRecoveryInputSchema,
  e2eeSetupInputSchema,
  type E2eeErrorCode,
} from "@/shared/schemas/e2ee"
import { rateLimit } from "../middleware/rateLimit"
import { protectedProcedure, router } from "../server"

const keySetService = new KeySetService({
  repository: new DrizzleKeySetRepository(db),
  // 問題が出たときに、新しく暗号化を始める人だけを止めるスイッチ（design.md の D7「戻し方」）
  canStartEncryption: () => process.env.E2EE_START_ENCRYPTION !== "off",
})

const TRPC_CODES: Record<E2eeErrorCode, TRPCError["code"]> = {
  [E2EE_ERRORS.keysExist]: "CONFLICT",
  [E2EE_ERRORS.noKeys]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.keyOutdated]: "CONFLICT",
  [E2EE_ERRORS.authKeyInvalid]: "FORBIDDEN",
  [E2EE_ERRORS.wrapExists]: "CONFLICT",
  [E2EE_ERRORS.wrapNotFound]: "NOT_FOUND",
  [E2EE_ERRORS.passkeyNotFound]: "NOT_FOUND",
  [E2EE_ERRORS.startEncryptionOff]: "PRECONDITION_FAILED",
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

/** 鍵の準備と包みの変更。ユーザーごとの回数の上限を合わせて数える */
const keyChangeProcedure = protectedProcedure.use(rateLimit(policies.e2eeKeyChange, "user"))

const NOTICE_LABEL = "暗号化の鍵の通知"

/**
 * E2EE コンテキストのルーター（#299 の段階 1）。どれもログイン中の本人の鍵の組だけを扱う（利用者の ID は入力で受け取らない）。
 * 入力の authKey は鍵を持つことの証しなので、ログ・エラーに出さない
 */
export const e2eeRouter = router({
  /** 自分の鍵の組と包み。準備の前は null */
  getKeySet: protectedProcedure.query(({ ctx }) => keySetService.getKeySet(ctx.userId)),

  /** 鍵の準備。先に鍵の組があれば E2EE_KEYS_EXIST */
  setup: keyChangeProcedure
    .input(e2eeSetupInputSchema)
    .mutation(({ input, ctx }) => withClientErrors(keySetService.setup(ctx.userId, input))),

  /** パスキーの包みを足す（上書きはしない） */
  addWrap: keyChangeProcedure.input(e2eeAddWrapInputSchema).mutation(async ({ input, ctx }) => {
    await withClientErrors(keySetService.addPasskeyWrap(ctx.userId, input))
    await notifyUserById(ctx.userId, NOTICE_LABEL, { kind: "e2ee-passkey-added" })
  }),

  /** 復旧キーの包みを差し替える（前の包みは論理削除） */
  replaceRecovery: keyChangeProcedure.input(e2eeReplaceRecoveryInputSchema).mutation(async ({ input, ctx }) => {
    await withClientErrors(keySetService.replaceRecovery(ctx.userId, input))
    await notifyUserById(ctx.userId, NOTICE_LABEL, { kind: "e2ee-recovery-replaced" })
  }),

  /** パスキーの包みを論理削除する */
  deleteWrap: keyChangeProcedure.input(e2eeDeleteWrapInputSchema).mutation(async ({ input, ctx }) => {
    await withClientErrors(keySetService.deletePasskeyWrap(ctx.userId, input))
    await notifyUserById(ctx.userId, NOTICE_LABEL, { kind: "e2ee-passkey-removed" })
  }),

  /** 個人のデータの暗号化を始める（何度呼んでもよい） */
  startEncryption: protectedProcedure.mutation(({ ctx }) => withClientErrors(keySetService.startEncryption(ctx.userId))),
})
