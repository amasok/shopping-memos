import { z } from "./z"
import { idSchema } from "./common"
import { userIdSchema } from "./groupKeys"

/** お知らせの一覧の件数。1 回で「見た」にできる件数も同じ（#376 の design D4） */
export const MAX_LISTED_NOTICES = 50

/** DB の timestamp に入らない日付で、エラーにしない */
const noticeDateSchema = z.date().min(new Date(0)).max(new Date("9999-12-31T23:59:59.999Z"))

/** 前の版の画面は expectedUserId を渡さないので、省略できる */
export const listNoticesInputSchema = z.object({ expectedUserId: userIdSchema.optional() }).strict().optional()

const PUSH_ENDPOINT_MAX_LENGTH = 2048
const pushEndpointSchema = z.string().min(1).max(PUSH_ENDPOINT_MAX_LENGTH)

/**
 * ブラウザのプッシュの購読（#376 の design D6）。鍵は base64url で、p256dh は 65 バイト、auth は 16 バイト。
 * 送り先のホストと鍵の中身は、ルーターで確かめる
 */
export const registerPushInputSchema = z
  .object({
    endpoint: pushEndpointSchema,
    p256dh: z.string().regex(/^[A-Za-z0-9_-]{87}$/),
    auth: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
    expectedUserId: userIdSchema,
  })
  .strict()

export const releasePushInputSchema = z.object({ endpoint: pushEndpointSchema }).strict()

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
