import { z } from "./z"
import { bytes32Schema, expectedUserIdSchema } from "./e2ee"
import { emailSchema } from "./email"
import {
  accessShape,
  groupIdSchema,
  groupKeyWrapSchema,
  publicKeySchema,
  sealedKeySchema,
  selfWrapSchema,
  userIdSchema,
} from "./groupKeys"

/**
 * groupInvites ルーターの入力（#300。design-invite.md）。どれも strict にして、QR の秘密など余計な値を受け取らない。
 * 本人の値・通行の値・QR の照合の値は、鍵や秘密を持つことの証しなので、ログ・エラーに出さない。アドレスも出さない
 */

const inviteIdSchema = z.string().uuid()
const expectedUser = { expectedUserId: expectedUserIdSchema }

/** 申し込む人の公開鍵と、その秘密鍵を持つことの証し */
const applicantShape = { identityProof: bytes32Schema, publicKey: publicKeySchema }

export const inviteByEmailInputSchema = z.object({ groupId: groupIdSchema, email: emailSchema, ...expectedUser }).strict()

export const groupInvitesOfGroupInputSchema = z.object({ groupId: groupIdSchema, ...expectedUser }).strict()

export const groupInvitesExpectedUserInputSchema = z.object(expectedUser).strict().optional()

export const cancelInviteInputSchema = z
  .object({ groupId: groupIdSchema, inviteId: inviteIdSchema, ...expectedUser })
  .strict()

/**
 * 外部のエージェントを使うグループだと、参加の前に見せた印（#428）。見せたときだけ付ける。
 * オフのグループでは付けないので、この欄を知らない前の版のサーバーでも断られない
 */
const agentsAcknowledgedShape = { agentsAcknowledged: z.literal(true).optional() }

export const requestJoinInputSchema = z
  .object({ inviteId: inviteIdSchema, ...applicantShape, ...agentsAcknowledgedShape, ...expectedUser })
  .strict()

export const declineInviteInputSchema = z.object({ inviteId: inviteIdSchema, ...expectedUser }).strict()

export const requestRekeyInputSchema = z.object({ groupId: groupIdSchema, ...applicantShape, ...expectedUser }).strict()

export const approveRequestInputSchema = z
  .object({
    ...accessShape,
    /** 申し込んだ人 */
    userId: userIdSchema,
    /** 承認する人が見た、申し込みの公開鍵 */
    publicKey: publicKeySchema,
    /** 申し込みの公開鍵で包んだ、今のグループの鍵 */
    sealed: sealedKeySchema,
    memberProof: bytes32Schema,
  })
  .strict()

export const rejectRequestInputSchema = z
  .object({ groupId: groupIdSchema, userId: userIdSchema, ...expectedUser })
  .strict()

export const createQrInputSchema = z
  .object({
    ...accessShape,
    /** SHA-256（QR の秘密から導いた照合の値） */
    lookupHash: bytes32Schema,
    /** QR の秘密から導いた鍵で包んだ、今のグループの鍵 */
    wrapped: groupKeyWrapSchema,
  })
  .strict()

export const closeQrInputSchema = z.object({ groupId: groupIdSchema, qrId: inviteIdSchema, ...expectedUser }).strict()

export const openQrInputSchema = z.object({ lookupValue: bytes32Schema, ...expectedUser }).strict()

export const joinByQrInputSchema = z
  .object({
    lookupValue: bytes32Schema,
    identityProof: bytes32Schema,
    ...selfWrapSchema.shape,
    ...agentsAcknowledgedShape,
    ...expectedUser,
  })
  .strict()

export type RequestJoinInput = z.infer<typeof requestJoinInputSchema>
export type RequestRekeyInput = z.infer<typeof requestRekeyInputSchema>
export type ApproveRequestInput = z.infer<typeof approveRequestInputSchema>
export type CreateQrInput = z.infer<typeof createQrInputSchema>
export type JoinByQrInput = z.infer<typeof joinByQrInputSchema>

/** 招待のメールの結果。宛先の上限に当たったときは sent と区別しない（design-invite.md の「回数の上限」） */
export type GroupInviteMailResult =
  | "sent"
  /** 今は送れない（送る人・IP・全体の上限）。招待は残っている */
  | "unavailable"
  /** 送信サービスのエラー。招待は残っている */
  | "failed"
