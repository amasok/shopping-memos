import { TRPCError } from "@trpc/server"
import { LOGIN_REQUIRED_MESSAGE } from "../error-format"
import { middleware } from "../server"
import type { Limiter } from "@/infrastructure/rate-limit/limiter"
import { toRateLimitKey } from "@/infrastructure/rate-limit/client-ip"

export const RATE_LIMITED_MESSAGE = "リクエストが多すぎます。しばらくしてからお試しください"

/**
 * 回数の制限の tRPC ミドルウェア（#239）。
 * `protectedProcedure.use(rateLimit(...))` の順に付ける（ログインの確認のあとに数え、
 * ログインしていない呼び出しで Redis のコマンドを使わない）。
 *
 * - `by: "user"`: ユーザー ID ごとに数える
 * - `by: "ip"`: 送信元 IP（IPv6 は /64）ごとに数える。clientIp が無いときは `unknown`
 */
export function rateLimit(limiter: Limiter, by: "user" | "ip") {
  return middleware(async ({ ctx, next }) => {
    if (!ctx.userId) {
      throw new TRPCError({ code: "UNAUTHORIZED", message: LOGIN_REQUIRED_MESSAGE })
    }
    const id = by === "user" ? ctx.userId : toRateLimitKey(ctx.clientIp ?? "unknown")
    const result = await limiter.check(id)
    if (!result.ok) {
      throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: RATE_LIMITED_MESSAGE })
    }
    return next()
  })
}
