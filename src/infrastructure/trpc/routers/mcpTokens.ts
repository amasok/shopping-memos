import { TRPCError } from "@trpc/server"
import { db } from "@/infrastructure/db/drizzle/client"
import { notifyUserById } from "@/infrastructure/auth/notifyUserById"
import { isMcpServerOn } from "@/infrastructure/env/switches"
import { policies } from "@/infrastructure/rate-limit/policies"
import { McpTokenService } from "@/modules/mcp/application/services/McpTokenService"
import { mcpTokenEnvironment } from "@/modules/mcp/domain/token"
import { DrizzleMcpTokenRepository } from "@/modules/mcp/infrastructure/DrizzleMcpTokenRepository"
import { e2eeExpectedUserInputSchema } from "@/shared/schemas/e2ee"
import { issueMcpTokenInputSchema, revokeMcpTokenInputSchema } from "@/shared/schemas/mcpTokens"
import { RATE_LIMITED_MESSAGE } from "../middleware/rateLimit"
import { protectedProcedure, router } from "../server"

const service = new McpTokenService({
  repository: new DrizzleMcpTokenRepository(db, mcpTokenEnvironment(process.env.VERCEL_ENV)),
  isServerOn: () => isMcpServerOn(),
})

/** 発行の 1 日の上限。サービスが authKey を確かめた後に呼ぶ（ログインできるだけの他人に、本人の枠を使わせない） */
function countIssue(userId: string) {
  return async () => {
    if (!(await policies.mcpTokenIssue.check(userId)).ok) {
      throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: RATE_LIMITED_MESSAGE })
    }
  }
}

/**
 * 外部のエージェントのトークンのルーター（#304）。ログイン中の本人の、今の環境のトークンだけを扱う。
 * トークンの秘密は受け取らない。入力の authKey・証しのハッシュ・包みは、ログ・エラーに出さない
 */
export const mcpTokensRouter = router({
  /** 発行する。MCP_SERVER が on でなければ断る */
  issue: protectedProcedure.input(issueMcpTokenInputSchema).mutation(async ({ input, ctx }) => {
    const issued = await service.issue(ctx.userId, input, countIssue(ctx.userId))
    // 本人でない発行に気づけるように知らせる
    await notifyUserById(ctx.userId, "外部のエージェントの通知", { kind: "mcp-token-created" })
    return issued
  }),

  /** 自分のトークン。発行できるか（serverOn）も返す */
  list: protectedProcedure.input(e2eeExpectedUserInputSchema).query(async ({ ctx }) => ({
    serverOn: isMcpServerOn(),
    tokens: await service.list(ctx.userId),
  })),

  /** 1 つ取り消す。鍵を開かなくてもでき、回数も数えない（止める側は急げるほうがよい）。ないトークンでも同じ応答 */
  revoke: protectedProcedure.input(revokeMcpTokenInputSchema).mutation(({ input, ctx }) => {
    return service.revoke(ctx.userId, input.id)
  }),

  /** 全部取り消す */
  revokeAll: protectedProcedure.input(e2eeExpectedUserInputSchema).mutation(({ ctx }) => {
    return service.revokeAll(ctx.userId)
  }),
})
