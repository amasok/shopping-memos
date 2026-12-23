import { z } from "./z"
import {
  E2EE_MIGRATION_BATCH,
  GROUP_KEY_ID_PATTERN,
  MAX_KEY_VERSION,
  authKeySchema,
  base64UrlByteLength,
  bytes32Schema,
  encryptedValue,
  expectedUserIdSchema,
  keyWrapSchema,
  reencryptRow,
  reencryptRowOptions,
} from "./e2ee"

/**
 * groupKeys ルーターの入力（#300。design.md の D1・D2）。どれも strict にして、鍵そのものなど余計な値を受け取らない。
 * 本人の値（identityProof）・通行の値（accessValue）は、鍵を持つことの証しなので、ログ・エラーに出さない
 */

const PUBLIC_KEY_BYTES = 65
const GROUP_KEY_WRAP_BYTES = 60
/** 一時の公開鍵 65 ‖ IV 12 ‖ 暗号文 32 ‖ タグ 16 */
const SEALED_KEY_BYTES = 125
/** 1 つの要求で送れる、相手や証しの数 */
const MAX_ENTRIES = 200

export const groupIdSchema = z.string().uuid()
export const userIdSchema = z.string().min(1).max(100)
const generationSchema = z.number().int().min(1).max(MAX_KEY_VERSION)

export const groupKeyIdSchema = z.string().regex(GROUP_KEY_ID_PATTERN)

/** 圧縮しない P-256 の点の base64url。点として読めることは、サーバーが登録のときに確かめる */
export const publicKeySchema = z
  .string()
  .regex(/^B[A-Za-z0-9_-]{86}$/)
  .refine((value) => base64UrlByteLength(value) === PUBLIC_KEY_BYTES)

/** `g1.<base64url(一時の公開鍵 ‖ IV ‖ 暗号文 ‖ タグ)>` */
export const sealedKeySchema = z
  .string()
  .regex(/^g1\.[A-Za-z0-9_-]{167}$/)
  .refine((value) => base64UrlByteLength(value.slice(3)) === SEALED_KEY_BYTES)

/** グループの鍵（32 バイト）を包んだ `w1.` */
export const groupKeyWrapSchema = keyWrapSchema.refine(
  (value) => base64UrlByteLength(value.slice(3)) === GROUP_KEY_WRAP_BYTES
)

export const selfWrapSchema = z
  .object({ publicKey: publicKeySchema, selfWrapped: groupKeyWrapSchema, memberProof: bytes32Schema })
  .strict()

const sealedWrapSchema = z
  .object({ userId: userIdSchema, publicKey: publicKeySchema, sealed: sealedKeySchema, memberProof: bytes32Schema })
  .strict()

/** 今のグループの鍵を持つことを示す、どの要求にも共通の入力 */
export const accessShape = {
  groupId: groupIdSchema,
  /** 端末が今の鍵だと思っている鍵 */
  keyId: groupKeyIdSchema,
  accessValue: bytes32Schema,
  expectedUserId: expectedUserIdSchema,
}

export const groupKeysExpectedUserInputSchema = z.object({ expectedUserId: expectedUserIdSchema }).strict().optional()

export const groupKeysGetStateInputSchema = z
  .object({ groupId: groupIdSchema, expectedUserId: expectedUserIdSchema })
  .strict()

export const registerIdentityInputSchema = z
  .object({
    authKey: authKeySchema,
    generation: generationSchema,
    publicKey: publicKeySchema,
    wrappedPrivateKey: keyWrapSchema,
    /** SHA-256（本人の値） */
    proofHash: bytes32Schema,
    /** 端末が見た、今の登録の公開鍵（なければ null）。違えば、ほかの端末が先に登録している */
    previousPublicKey: publicKeySchema.nullable(),
    /** 自分が鍵を持つグループの、新しい公開鍵の証し */
    memberProofs: z
      .array(z.object({ keyId: groupKeyIdSchema, memberProof: bytes32Schema }).strict())
      .max(MAX_ENTRIES)
      .default([]),
    expectedUserId: expectedUserIdSchema,
  })
  .strict()

export const startGroupEncryptionInputSchema = z
  .object({
    groupId: groupIdSchema,
    /** 登録した秘密鍵から導いた、本人の値 */
    identityProof: bytes32Schema,
    keyId: groupKeyIdSchema,
    /** SHA-256（通行の値） */
    accessHash: bytes32Schema,
    self: selfWrapSchema,
    others: z.array(sealedWrapSchema).max(MAX_ENTRIES),
    expectedUserId: expectedUserIdSchema,
  })
  .strict()

export const groupPendingRowsInputSchema = z
  .object({
    ...accessShape,
    limit: z.number().int().min(1).max(E2EE_MIGRATION_BATCH).default(E2EE_MIGRATION_BATCH),
  })
  .strict()

export const groupReencryptInputSchema = z
  .object({
    ...accessShape,
    rows: z
      .array(
        z.discriminatedUnion("table", [...reencryptRowOptions, reencryptRow("groups", { name: encryptedValue })])
      )
      .min(1)
      .max(E2EE_MIGRATION_BATCH),
  })
  .strict()

export const completeGroupEncryptionInputSchema = z.object(accessShape).strict()

export const rotateGroupKeyInputSchema = z
  .object({
    ...accessShape,
    newKeyId: groupKeyIdSchema,
    /** 新しい鍵の版（今の版 + 1） */
    version: z.number().int().min(2).max(MAX_KEY_VERSION),
    /** 新しい鍵の、SHA-256（通行の値） */
    accessHash: bytes32Schema,
    /** 新しい鍵で包んだ、今の鍵 */
    previousWrapped: groupKeyWrapSchema,
    self: selfWrapSchema,
    others: z.array(sealedWrapSchema).max(MAX_ENTRIES),
    /** 証しが合わないなどで、新しい鍵を渡さない人（鍵待ちになる） */
    excluded: z.array(userIdSchema).max(MAX_ENTRIES).default([]),
  })
  .strict()

export const saveSelfWrapInputSchema = z
  .object({ ...accessShape, generation: generationSchema, selfWrapped: groupKeyWrapSchema })
  .strict()

export const rewrapAfterResetInputSchema = z.object({ ...accessShape, ...selfWrapSchema.shape }).strict()

export type RegisterIdentityInput = z.infer<typeof registerIdentityInputSchema>
export type StartGroupEncryptionInput = z.infer<typeof startGroupEncryptionInputSchema>
export type GroupReencryptInput = z.infer<typeof groupReencryptInputSchema>
export type GroupReencryptRow = GroupReencryptInput["rows"][number]
export type RotateGroupKeyInput = z.infer<typeof rotateGroupKeyInputSchema>
export type SaveSelfWrapInput = z.infer<typeof saveSelfWrapInputSchema>
export type RewrapAfterResetInput = z.infer<typeof rewrapAfterResetInputSchema>
/** 今のグループの鍵を持つことの証し */
export type GroupAccess = z.infer<typeof completeGroupEncryptionInputSchema>
