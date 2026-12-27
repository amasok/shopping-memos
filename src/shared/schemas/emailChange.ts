import { z } from "./z"
import { emailSchema } from "./email"
import { userIdSchema } from "./groupKeys"

/** アドレスの変更を断るときの符号（TRPCError の message。#462） */
export const EMAIL_CHANGE_ERRORS = {
  /** 今と同じアドレス */
  same: "EMAIL_CHANGE_SAME",
  /** 前のコードを作ってから 60 秒たっていない */
  tooSoon: "EMAIL_CHANGE_RESEND_TOO_SOON",
  /** コードがない・期限切れ・別のセッションで始めた・3 回使った。区別しない */
  expired: "EMAIL_CHANGE_EXPIRED",
  /** コードが合わない（別のアドレスを入れたときも）。アドレスが使われているかは、これでは分からない */
  invalidCode: "EMAIL_CHANGE_INVALID_CODE",
  /** 別のアカウントで使われている。コードが合った後にだけ返す */
  inUse: "EMAIL_CHANGE_IN_USE",
} as const
export type EmailChangeErrorCode = (typeof EMAIL_CHANGE_ERRORS)[keyof typeof EMAIL_CHANGE_ERRORS]

/** expectedUserId は画面が思っている利用者。別のタブで利用者が替わった画面が、今の利用者のアドレスを変えないように、省略を許さない */
export const startEmailChangeInputSchema = z.object({ expectedUserId: userIdSchema, newEmail: emailSchema }).strict()

export const confirmEmailChangeInputSchema = z
  .object({ expectedUserId: userIdSchema, newEmail: emailSchema, code: z.string().regex(/^\d{6}$/) })
  .strict()
