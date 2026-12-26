import { identityWrapAad } from "./aad"
import { E2eeCryptoError, assertKeyBytes, fromBase64Url, toBase64Url, utf8, type Bytes } from "./bytes"
import { hkdf } from "./keys"
import type { DataKey } from "./kinds"
import { unwrapBytes, wrapBytes } from "./wrap"

/**
 * 公開鍵の組（#300。design.md の D1）: 利用者ごとの ECDH P-256。グループの鍵を受け取るためだけに使う。
 * 公開鍵は、圧縮しない点の 65 バイトの base64url。秘密鍵（PKCS#8）は本人の DK で包んでサーバーに置く
 */

const ECDH = { name: "ECDH", namedCurve: "P-256" } as const
/** 圧縮しない点（0x04 ‖ x ‖ y）の長さ */
export const PUBLIC_KEY_BYTES = 65
const UNCOMPRESSED_POINT = 4
const PROOF_INFO = "shopping-memos/e2ee/identity/proof/v1"

export interface IdentityKey {
  publicKey: string
  /** 取り出せない秘密鍵（deriveBits だけ） */
  privateKey: CryptoKey
  /** 本人の値。秘密鍵を持つことをサーバーに示す（サーバーは hashSecretValue だけを置く）。ログ・エラーに出さない */
  proof: string
}

/** 公開鍵を読む。形・長さが違うか、P-256 の点でなければ E2eeCryptoError */
export async function importPublicKey(publicKey: string): Promise<CryptoKey> {
  const raw = fromBase64Url(publicKey)
  if (raw.length !== PUBLIC_KEY_BYTES || raw[0] !== UNCOMPRESSED_POINT) throw new E2eeCryptoError("format")
  try {
    return await crypto.subtle.importKey("raw", raw, ECDH, true, [])
  } catch {
    throw new E2eeCryptoError("format")
  }
}

/** 秘密鍵のスカラー（32 バイト）から、本人の値を導く。PKCS#8 の細かい形は環境で違いうるので使わない */
async function deriveProof(privateKey: CryptoKey, userId: string): Promise<string> {
  const { d } = await crypto.subtle.exportKey("jwk", privateKey)
  const scalar = fromBase64Url(d ?? "")
  assertKeyBytes(scalar)
  return toBase64Url(await hkdf(scalar, utf8(userId), utf8(PROOF_INFO)))
}

async function toIdentityKey(pkcs8: Bytes, publicKey: string, userId: string): Promise<IdentityKey> {
  const [extractable, privateKey] = await Promise.all([
    crypto.subtle.importKey("pkcs8", pkcs8, ECDH, true, ["deriveBits"]),
    crypto.subtle.importKey("pkcs8", pkcs8, ECDH, false, ["deriveBits"]),
  ])
  return { publicKey, privateKey, proof: await deriveProof(extractable, userId) }
}

/** 公開鍵の組を作り、秘密鍵を本人の DK で包む。generation は個人の鍵の世代 */
export async function generateIdentityKey(
  dataKey: DataKey,
  userId: string,
  generation: number
): Promise<IdentityKey & { wrappedPrivateKey: string }> {
  const pair = await crypto.subtle.generateKey(ECDH, true, ["deriveBits"])
  const publicKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)))
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey))
  try {
    const wrappedPrivateKey = await wrapBytes(dataKey, identityWrapAad(userId, generation, publicKey), pkcs8)
    return { ...(await toIdentityKey(pkcs8, publicKey, userId)), wrappedPrivateKey }
  } finally {
    pkcs8.fill(0)
  }
}

/**
 * 登録済みの公開鍵の組を開く。公開鍵は包みの AAD に入っているので、サーバーが返した公開鍵が、
 * この秘密鍵と対になるものでなければ E2eeCryptoError になる（端末は authKey で登録し直す）
 */
export async function openIdentityKey(
  dataKey: DataKey,
  userId: string,
  generation: number,
  { publicKey, wrappedPrivateKey }: { publicKey: string; wrappedPrivateKey: string }
): Promise<IdentityKey> {
  const pkcs8 = await unwrapBytes(dataKey, identityWrapAad(userId, generation, publicKey), wrappedPrivateKey)
  try {
    return await toIdentityKey(pkcs8, publicKey, userId)
  } finally {
    pkcs8.fill(0)
  }
}
