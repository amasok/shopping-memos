import { z } from "./z"
import { idSchema } from "./common"
import { userIdSchema } from "./groupKeys"

/** お知らせの一覧の件数。1 回で「見た」にできる件数も同じ（#376 の design D4） */
export const MAX_LISTED_NOTICES = 50

/** DB の timestamp に入らない日付で、エラーにしない */
const noticeDateSchema = z.date().min(new Date(0)).max(new Date("9999-12-31T23:59:59.999Z"))

/**
 * createdAt は、一覧で受け取った値。見た後に新しくなったお知らせを、見たことにしないために使う。
 * expectedUserId は画面が思っている利用者で、省略を許さない（requestAccountDeletionInputSchema と同じ）
 */
export const markNoticesReadInputSchema = z
  .object({
    notices: z
      .array(z.object({ id: idSchema, createdAt: noticeDateSchema }).strict())
      .min(1)
      .max(MAX_LISTED_NOTICES),
    expectedUserId: userIdSchema,
  })
  .strict()
