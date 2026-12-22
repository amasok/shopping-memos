import { TRPCError } from "@trpc/server"
import { SESSION_USER_CHANGED } from "@/shared/schemas/e2ee"

/**
 * 画面が思っている利用者と、セッションの利用者が違えば断る（#299）。
 * 別のタブで利用者が替わったのに気づいていない画面が、前の利用者の鍵や変更を今の利用者に書かないようにする。
 * 認可は ctx.userId で行い、この値は使わない（省略した呼び出しは確かめない）
 */
export function assertExpectedUser(ctx: { userId: string }, input: { expectedUserId?: string } | undefined): void {
  if (input?.expectedUserId !== undefined && input.expectedUserId !== ctx.userId) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: SESSION_USER_CHANGED })
  }
}
