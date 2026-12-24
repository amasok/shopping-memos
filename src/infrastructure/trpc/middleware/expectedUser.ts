import { TRPCError } from "@trpc/server"
import { SESSION_USER_CHANGED } from "@/shared/schemas/e2ee"

function propertyOf(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined
}

/**
 * 画面が思っている利用者（入力の expectedUserId）と、セッションの利用者が違えば断る（#299）。
 * 別のタブで利用者が替わったのに気づいていない画面が、前の利用者の鍵や変更を今の利用者に書かないようにする。
 * 認可は ctx.userId で行い、この値は使わない（省略した呼び出しは確かめない。前の版の端末のため）。
 *
 * protectedProcedure が、入力の検証と回数の制限より前に、検証していない生の入力で呼ぶ（#388）。
 * - 文字列でない値は、ここでは見ない（あとの入力の検証が断る）。文字列なら、長すぎるものも含めて、違えば断る
 * - 見る場所は、入力のいちばん上と、identity.createGroup の encryption の中。ほかの場所に expectedUserId を持つ
 *   スキーマを足したら、ここにも足す（routers/__tests__/guards.test.ts が、照合されない場所を見つけて落ちる）
 */
export function assertExpectedUser(userId: string, rawInput: unknown): void {
  const expected = [
    propertyOf(rawInput, "expectedUserId"),
    propertyOf(propertyOf(rawInput, "encryption"), "expectedUserId"),
  ]
  if (expected.some((value) => typeof value === "string" && value !== userId)) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: SESSION_USER_CHANGED })
  }
}
