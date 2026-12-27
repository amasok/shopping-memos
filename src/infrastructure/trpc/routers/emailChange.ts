import { TRPCError } from "@trpc/server"
import {
  createEmailChangeCodeHasher,
  notifyPreviousEmail,
  sendEmailChangeCode,
} from "@/infrastructure/auth/emailChangeMail"
import { resolveAuthEnv } from "@/infrastructure/auth/env"
import { createOtpIdentifiers } from "@/infrastructure/auth/otpIdentifier"
import { createKeyedHasher } from "@/infrastructure/crypto/keyedHash"
import { db } from "@/infrastructure/db/drizzle/client"
import { UNKNOWN_IP } from "@/infrastructure/http/clientIp"
import { policies } from "@/infrastructure/rate-limit/policies"
import { DrizzleEmailChangeRepository } from "@/modules/identity/infrastructure/repositories/DrizzleEmailChangeRepository"
import { confirmEmailChangeInputSchema, startEmailChangeInputSchema } from "@/shared/schemas/emailChange"
import { LOGIN_REQUIRED_MESSAGE } from "../error-format"
import { RATE_LIMITED_MESSAGE } from "../middleware/rateLimit"
import { freshSessionProcedure, protectedProcedure, router } from "../server"

function createDeps() {
  const env = resolveAuthEnv(process.env)
  return {
    repository: new DrizzleEmailChangeRepository(db, {
      identifiers: createOtpIdentifiers(env.otpEventHmacKey),
      hashCode: createEmailChangeCodeHasher(env.secret),
    }),
    recipientKey: createKeyedHasher(env.otpEventHmacKey, "emailChangeRecipient"),
  }
}

let deps: ReturnType<typeof createDeps> | undefined

/** 最初に使うときに作る（モジュールの読み込みで環境変数を確かめると `next build` が落ちるため） */
function getDeps() {
  deps ??= createDeps()
  return deps
}

/** 人と IP の上限を超えたら断る。宛先の上限は、超えたことを知らせず、送らないだけにする */
async function checkLimits(userId: string, ip: string, recipientKey: string): Promise<"send" | "silent"> {
  const isAllowed =
    (await policies.emailChangePerUser.check(userId)).ok && (await policies.emailChangePerIp.check(ip)).ok
  if (!isAllowed) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: RATE_LIMITED_MESSAGE })
  return (await policies.emailChangePerRecipient.check(recipientKey)).ok ? "send" : "silent"
}

function requireSessionId(sessionId: string | undefined): string {
  if (!sessionId) throw new TRPCError({ code: "UNAUTHORIZED", message: LOGIN_REQUIRED_MESSAGE })
  return sessionId
}

/**
 * ログイン用のメールアドレスを変える（#462）。断るときの message は EMAIL_CHANGE_ERRORS の符号。
 * 入力のアドレスとコードは、ログ・エラーに出さない
 */
export const emailChangeRouter = router({
  /** 新しいアドレスにコードを送る。アドレスが使われていても、宛先の上限で送らなくても、同じ応答 */
  start: freshSessionProcedure.input(startEmailChangeInputSchema).mutation(async ({ input: { newEmail }, ctx }) => {
    const { userId } = ctx
    const sessionId = requireSessionId(ctx.sessionId)
    const { repository, recipientKey } = getDeps()
    const code = await repository.begin(
      { userId, sessionId, newEmail },
      {
        now: new Date(),
        checkLimits: () => checkLimits(userId, ctx.clientIp ?? UNKNOWN_IP, recipientKey(newEmail)),
      }
    )
    if (code !== null) await sendEmailChangeCode(newEmail, code)
    return { success: true as const }
  }),

  /** コードを確かめて変える。直近のログインは start で確かめ、同じセッションの 5 分以内だけなので、ここでは求めない */
  confirm: protectedProcedure
    .input(confirmEmailChangeInputSchema)
    .mutation(async ({ input: { newEmail, code }, ctx }) => {
      const now = new Date()
      const { previousEmail } = await getDeps().repository.confirm(
        {
          userId: ctx.userId,
          sessionId: requireSessionId(ctx.sessionId),
          newEmail,
          code,
          ip: ctx.clientIp ?? UNKNOWN_IP,
        },
        now
      )
      await notifyPreviousEmail(previousEmail, now)
      return { success: true as const }
    }),
})
