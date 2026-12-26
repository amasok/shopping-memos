import { KEY_BYTES, assertKeyBytes, fromBase64Url, randomBytes, sha256, toBase64Url, utf8, type Bytes } from "./bytes"
import type {
  AccountKeyBytes,
  DataKey,
  DataKeyBytes,
  McpRequestKey,
  SecretBytes,
  StoredAccountKey,
  WrappingKey,
} from "./kinds"

/**
 * 鍵の階層（#299。design.md の D1）
 *
 * PRF・復旧キー ─HKDF→ KEK ─包む→ AK ─HKDF→ wrapKey ─包む→ DK ─暗号化→ 値
 *
 * AK そのものは暗号の処理に使わず、HKDF の入力にだけ使う（用途ごとに鍵を分ける）
 */

const INFO = {
  kekPasskey: "shopping-memos/e2ee/kek/passkey/v1",
  kekRecovery: "shopping-memos/e2ee/kek/recovery/v1",
  wrap: "shopping-memos/e2ee/wrap/v1",
  auth: "shopping-memos/e2ee/auth/v1",
  kekMcp: "shopping-memos/e2ee/kek/mcp/v1",
  mcpProof: "shopping-memos/mcp/proof/v1",
  mcpRequest: "shopping-memos/mcp/request/v1",
} as const

/** 復旧キーの秘密の部分のバイト数（128 ビット） */
export const RECOVERY_SECRET_BYTES = 16

/** HKDF-SHA256 で 32 バイトを導く。入力は十分な乱数だけ（遅い KDF は使わない） */
export async function hkdf(secret: Bytes, salt: Bytes, info: Bytes): Promise<Bytes> {
  const base = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"])
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, base, KEY_BYTES * 8))
}

/** 取り出せない AES-256-GCM の鍵にする。種類の印は、このフォルダの呼んだ関数が付ける */
export async function importRawAesKey(raw: Bytes): Promise<CryptoKey> {
  assertKeyBytes(raw)
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"])
}

/** 個人のデータの鍵（DK）を、取り出せない AES-256-GCM の鍵にする */
export async function importAesKey(dataKey: DataKeyBytes): Promise<DataKey> {
  return (await importRawAesKey(dataKey)) as DataKey
}

/**
 * アカウントの鍵（AK）を、端末の DB に置ける取り出せる CryptoKey にする。
 * パスキーで開けない端末だけで使う（design-local.md）。置くための形で、この鍵で暗号化はしない
 */
export async function importAccountKey(accountKey: AccountKeyBytes): Promise<StoredAccountKey> {
  assertKeyBytes(accountKey)
  return (await crypto.subtle.importKey("raw", accountKey, "AES-GCM", true, ["encrypt"])) as StoredAccountKey
}

/** importAccountKey の逆 */
export async function exportAccountKey(key: StoredAccountKey): Promise<AccountKeyBytes> {
  return new Uint8Array(await crypto.subtle.exportKey("raw", key)) as AccountKeyBytes
}

/** アカウントの鍵（AK）を作る */
export function generateAccountKey(): AccountKeyBytes {
  return randomBytes(KEY_BYTES) as AccountKeyBytes
}

/** 個人のデータの鍵（DK）を作る */
export function generateDataKey(): DataKeyBytes {
  return randomBytes(KEY_BYTES) as DataKeyBytes
}

/** パスキーの PRF の出力（32 バイト）から、AK を包む鍵 */
export async function derivePasskeyKek(prfOutput: SecretBytes, userId: string): Promise<WrappingKey<"account">> {
  assertKeyBytes(prfOutput)
  return (await importRawAesKey(await hkdf(prfOutput, utf8(userId), utf8(INFO.kekPasskey)))) as WrappingKey<"account">
}

/** 復旧キーの秘密の部分（parseRecoveryKey の値）から、AK を包む鍵 */
export async function deriveRecoveryKek(secret: SecretBytes, userId: string): Promise<WrappingKey<"account">> {
  if (secret.length !== RECOVERY_SECRET_BYTES) throw new Error("復旧キーの長さが違います")
  return (await importRawAesKey(await hkdf(secret, utf8(userId), utf8(INFO.kekRecovery)))) as WrappingKey<"account">
}

/** AK から、DK を包む鍵 */
export async function deriveWrapKey(accountKey: AccountKeyBytes, userId: string): Promise<WrappingKey<"data">> {
  assertKeyBytes(accountKey)
  return (await importRawAesKey(await hkdf(accountKey, utf8(userId), utf8(INFO.wrap)))) as WrappingKey<"data">
}

/** AK から、鍵を持つことの証し（authKey）。base64url。包みを変える要求にだけ入れ、ログ・エラーに出さない */
export async function deriveAuthKey(accountKey: AccountKeyBytes, userId: string): Promise<string> {
  assertKeyBytes(accountKey)
  return toBase64Url(await hkdf(accountKey, utf8(userId), utf8(INFO.auth)))
}

// ---- 外部のエージェントのトークン（#304。openspec の 304-mcp-server の design-keys.md） ----

/** トークンの秘密（32 バイトの乱数）から、DK を包む鍵。端末が包み、サーバーが要求の間だけ開く */
export async function deriveMcpKek(secret: SecretBytes, tokenId: string): Promise<WrappingKey<"data">> {
  assertKeyBytes(secret)
  const raw = await hkdf(secret, utf8(tokenId), utf8(INFO.kekMcp))
  try {
    return (await importRawAesKey(raw)) as WrappingKey<"data">
  } finally {
    raw.fill(0)
  }
}

/** トークンの秘密から、トークンが本物かを確かめる「証しの値」。base64url。サーバーには SHA-256（hashSecretValue）だけを置く */
export async function deriveMcpProof(secret: SecretBytes, tokenId: string): Promise<string> {
  assertKeyBytes(secret)
  return toBase64Url(await hkdf(secret, utf8(tokenId), utf8(INFO.mcpProof)))
}

/**
 * データの鍵（DK）から、エージェントの要求の行と操作の ID を作る HMAC の鍵。トークンごとに違う。
 * ID は DB に残るので、鍵のないハッシュにすると、短い商品の名前を総当たりで当てられる
 */
export async function deriveMcpRequestKey(dataKey: DataKeyBytes, tokenId: string): Promise<McpRequestKey> {
  assertKeyBytes(dataKey)
  const raw = await hkdf(dataKey, utf8(tokenId), utf8(INFO.mcpRequest))
  try {
    const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
    return key as McpRequestKey
  } finally {
    raw.fill(0)
  }
}

/** サーバーに置く SHA-256(authKey)。base64url。ハッシュの入力は authKey の 32 バイト（文字列ではない） */
export async function hashAuthKey(authKey: string): Promise<string> {
  return hashSecretValue(authKey)
}

/**
 * 鍵を持つことを示す値（authKey・本人の値・通行の値・QR の照合の値）の、サーバーに置く SHA-256。base64url。
 * どれも 32 バイトで、ハッシュの入力は値のバイト列（文字列ではない）
 */
export async function hashSecretValue(value: string): Promise<string> {
  const bytes = fromBase64Url(value)
  assertKeyBytes(bytes)
  return toBase64Url(await sha256(bytes))
}
