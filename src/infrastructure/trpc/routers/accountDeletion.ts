import { TRPCError } from "@trpc/server"
import { notifyGroupKeyLoss } from "@/infrastructure/auth/groupKeyLossMail"
import { notifyUserById } from "@/infrastructure/auth/notifyUserById"
import { db } from "@/infrastructure/db/drizzle/client"
import { policies } from "@/infrastructure/rate-limit/policies"
import { accountDeletionEnvironment } from "@/modules/identity/domain/services/accountDeletionPolicy"
import {
  AccountDeletionRequestError,
  DrizzleAccountDeletionRepository,
} from "@/modules/identity/infrastructure/repositories/DrizzleAccountDeletionRepository"
import {
  cancelAccountDeletionInputSchema,
  groupDepartureNoticeInputSchema,
  requestAccountDeletionInputSchema,
} from "@/shared/schemas/accountDeletion"
import { assertExpectedUser } from "../middleware/expectedUser"
import { verifyGroupMembership } from "../middleware/groupAuth"
import { RATE_LIMITED_MESSAGE } from "../middleware/rateLimit"
import { freshSessionProcedure, protectedProcedure, router } from "../server"

const repository = new DrizzleAccountDeletionRepository(db, () => accountDeletionEnvironment(process.env.VERCEL_ENV))

const NOTICE_LABEL = "退会の通知"

async function countRequest(userId: string): Promise<void> {
  if (!(await policies.accountDeletion.check(userId)).ok) {
    throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: RATE_LIMITED_MESSAGE })
  }
}

/** 内容の誤りを、符号だけを message に持つ TRPCError にする */
async function withClientErrors<T>(work: Promise<T>): Promise<T> {
  try {
    return await work
  } catch (error) {
    if (error instanceof AccountDeletionRequestError) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: error.code })
    }
    throw error
  }
}

/**
 * 退会のルーター（#360）。どれもログイン中の本人の申し込みだけを扱う（利用者は ctx で決める）。
 * 他人の利用者 ID や、申し込みの有無を入力に取る手続きは作らない
 */
export const accountDeletionRouter = router({
  /** 本人のグループと、ほかのメンバー（退会の画面で行き先を選ぶため） */
  preview: protectedProcedure.query(async ({ ctx }) => ({ groups: await repository.preview(ctx.userId) })),

  /** 自分の申し込み。なければ null */
  status: protectedProcedure.query(async ({ ctx }) => {
    const executeAfter = await repository.findExecuteAfter(ctx.userId)
    return executeAfter ? { executeAfter } : null
  }),

  /** 申し込む。すでにあれば、期限を変えずにそれを返す。直近のログインが要る */
  request: freshSessionProcedure.input(requestAccountDeletionInputSchema).mutation(async ({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    const { executeAfter, created, keyLossGroups } = await withClientErrors(
      repository.request(ctx.userId, input, { now: new Date(), beforeSave: () => countRequest(ctx.userId) })
    )
    if (created) {
      await notifyUserById(ctx.userId, NOTICE_LABEL, { kind: "account-deletion-requested", executeAfter })
      await notifyGroupKeyLoss(ctx.userId, keyLossGroups, executeAfter)
    }
    return { executeAfter }
  }),

  /** 取り消す。ログインだけででき、回数では止めない。申し込みがなければ cancelled が false */
  cancel: protectedProcedure.input(cancelAccountDeletionInputSchema).mutation(async ({ input, ctx }) => {
    assertExpectedUser(ctx, input)
    const cancelled = await repository.cancel(ctx.userId)
    if (cancelled) await notifyUserById(ctx.userId, NOTICE_LABEL, { kind: "account-deletion-cancelled" })
    return { cancelled }
  }),

  /** グループが消える日か、読めなくなりうる日。メンバーだけ。なければ null */
  groupNotice: protectedProcedure.input(groupDepartureNoticeInputSchema).query(async ({ input, ctx }) => {
    await verifyGroupMembership(input.groupId, ctx.userId)
    return repository.findGroupNotice(input.groupId)
  }),
})
