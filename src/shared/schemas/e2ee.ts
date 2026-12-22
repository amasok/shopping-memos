import { z } from "./z"
import { TEXT_LIMITS } from "./limits"

/**
 * 個人のデータの E2EE（#299）の値の形と大きさの上限。サーバーの検証と端末で共用する。
 * サーバーは中身を読めないので、ここで見るのは形と大きさだけ（design.md の D3）
 */

/** 端末で暗号化した値の印。`e1.p<版>.<base64url(IV ‖ 暗号文 ‖ タグ)>` */
export const E1_PREFIX = "e1."
const E1_PATTERN = /^e1\.p([1-9][0-9]*)\.([A-Za-z0-9_-]+)$/

/** AES-GCM の IV（12 バイト）とタグ（16 バイト） */
export const ENVELOPE_OVERHEAD_BYTES = 28
/** 鍵の版（世代）の上限。DB の integer に収まる値だけを版として扱う */
const MAX_KEY_VERSION = 2 ** 31 - 1

/**
 * 暗号化する列の平文の上限（UTF-8 のバイト数）。今の文字数の上限（UTF-16 の単位）の 3 倍なので、
 * 文字数の上限に収まる値はすべて通る
 */
export const TEXT_BYTE_LIMITS = {
  itemName: TEXT_LIMITS.itemName * 3,
  listName: TEXT_LIMITS.listName * 3,
  listItemName: TEXT_LIMITS.listItemName * 3,
  tagName: TEXT_LIMITS.tagName * 3,
  location: TEXT_LIMITS.location * 3,
  memo: TEXT_LIMITS.memo * 3,
} as const

/** 最後の文字の余りのビットが 0 になる文字（文字数を 4 で割った余りごと） */
const BASE64URL_LAST_CHARS: Record<number, string | undefined> = { 2: "AQgw", 3: "AEIMQUYcgkosw048" }

/** base64url（詰め物なし）の値の元のバイト数。あり得ない長さか、余りのビットが 0 でなければ null（端末が復号できない） */
function base64UrlByteLength(value: string): number | null {
  const rest = value.length % 4
  if (rest === 1) return null
  if (BASE64URL_LAST_CHARS[rest]?.includes(value.slice(-1)) === false) return null
  return Math.floor((value.length * 3) / 4)
}

export interface E1Envelope {
  /** 鍵の版（個人の鍵の世代） */
  version: number
  /** 本体（IV ‖ 暗号文 ‖ タグ）のバイト数 */
  bodyBytes: number
}

/** `e1.` の値の形を読む。形が合わなければ null（復号はしない） */
export function parseE1Envelope(value: string): E1Envelope | null {
  const match = E1_PATTERN.exec(value)
  if (!match) return null
  const version = Number(match[1])
  const bodyBytes = base64UrlByteLength(match[2])
  if (version > MAX_KEY_VERSION || bodyBytes === null || bodyBytes < ENVELOPE_OVERHEAD_BYTES) return null
  return { version, bodyBytes }
}

/** `e1.` の値の形か */
export function isE1Envelope(value: string): boolean {
  return parseE1Envelope(value) !== null
}

/**
 * 暗号化する列の値の大きさと形が正しいか。`e1.` で始まるなら形と本体の大きさ、ほかは平文として UTF-8 のバイト数を見る。
 * 版が利用者の今の世代と同じか・平文を書いてよいかは、利用者の状態を読む側で確かめる
 */
export function isWithinEncryptedTextLimit(value: string, maxBytes: number): boolean {
  if (value.startsWith(E1_PREFIX)) {
    const envelope = parseE1Envelope(value)
    return envelope !== null && envelope.bodyBytes <= maxBytes + ENVELOPE_OVERHEAD_BYTES
  }
  // UTF-8 のバイト数は文字数（UTF-16 の単位）以上なので、長すぎる値はバイトに直さずに断る
  return value.length <= maxBytes && new TextEncoder().encode(value).length <= maxBytes
}

/** 暗号化する列（名前・メモ・購入場所）の検証。値はエラーに含めない */
export function encryptedTextSchema(maxBytes: number) {
  return z.string().refine((value) => isWithinEncryptedTextLimit(value, maxBytes), {
    message: `${maxBytes} バイト以内の値か、正しい形の暗号文だけを受け付けます`,
  })
}

// ------------------------------------------------------------
// 鍵の包み（e2ee ルーターの入力）
// ------------------------------------------------------------

/** 鍵の包みの長さの上限（`w1.` を含む文字数） */
export const KEY_WRAP_MAX_LENGTH = 512
/** 1 回の準備で送れるパスキーの包みの数（パスキーの上限と同じ） */
const MAX_PASSKEY_WRAPS = 10

/** `w1.<base64url(IV ‖ 暗号文 ‖ タグ)>` */
export const keyWrapSchema = z
  .string()
  .max(KEY_WRAP_MAX_LENGTH)
  .regex(/^w1\.[A-Za-z0-9_-]+$/)
  .refine((value) => (base64UrlByteLength(value.slice(3)) ?? 0) > ENVELOPE_OVERHEAD_BYTES)

/** 32 バイトの値の base64url（詰め物なし）。最後の文字の余りのビットは 0 */
const bytes32Schema = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/)

/** AK から導いた authKey。ログ・エラーに出さない */
export const authKeySchema = bytes32Schema

/** WebAuthn の credential ID（1023 バイトまで）の base64url */
export const credentialIdSchema = z.string().max(1364).regex(/^[A-Za-z0-9_-]+$/)

const passkeyWrapSchema = z.object({ credentialId: credentialIdSchema, wrapped: keyWrapSchema }).strict()

/**
 * 鍵の準備。復旧キーの包み（AK）と account の包み（AK から導いた鍵で包んだ DK）は必須。
 * strict にして、鍵そのものなど余計な値を受け取らない
 */
export const e2eeSetupInputSchema = z
  .object({
    /** 端末が包みの AAD に入れた版。サーバーの今の世代と違えば断る */
    generation: z.number().int().min(1).max(MAX_KEY_VERSION),
    /** SHA-256(authKey) */
    authKeyHash: bytes32Schema,
    recoveryWrap: keyWrapSchema,
    accountWrap: keyWrapSchema,
    passkeyWraps: z
      .array(passkeyWrapSchema)
      .max(MAX_PASSKEY_WRAPS)
      .refine((wraps) => new Set(wraps.map((w) => w.credentialId)).size === wraps.length)
      .default([]),
  })
  .strict()

export type E2eeSetupInput = z.infer<typeof e2eeSetupInputSchema>

export const e2eeAddWrapInputSchema = z
  .object({ authKey: authKeySchema, credentialId: credentialIdSchema, wrapped: keyWrapSchema })
  .strict()

export const e2eeReplaceRecoveryInputSchema = z.object({ authKey: authKeySchema, wrapped: keyWrapSchema }).strict()

export const e2eeDeleteWrapInputSchema = z.object({ authKey: authKeySchema, wrapId: z.string().uuid() }).strict()

/** e2ee ルーターが返すエラーの符号（TRPCError の message） */
export const E2EE_ERRORS = {
  keysExist: "E2EE_KEYS_EXIST",
  noKeys: "E2EE_NO_KEYS",
  keyOutdated: "E2EE_KEY_OUTDATED",
  authKeyInvalid: "E2EE_AUTH_KEY_INVALID",
  wrapExists: "E2EE_WRAP_EXISTS",
  wrapNotFound: "E2EE_WRAP_NOT_FOUND",
  passkeyNotFound: "E2EE_PASSKEY_NOT_FOUND",
  startEncryptionOff: "E2EE_START_ENCRYPTION_OFF",
} as const

export type E2eeErrorCode = (typeof E2EE_ERRORS)[keyof typeof E2EE_ERRORS]
