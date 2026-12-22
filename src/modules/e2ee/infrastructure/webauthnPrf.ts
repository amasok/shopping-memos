import { authClient } from "@/infrastructure/auth/client"
import { toBase64Url, fromBase64Url, type Bytes } from "../domain/crypto"
import type { PasskeyPrf } from "../application/client/keyOperations"

/**
 * パスキーの PRF を求める所（#299 の段階 2。design.md の D2）
 *
 * PRF の値は、暗号化の鍵を開く鍵のもと。この端末のメモリだけで使い、サーバー・ログ・エラーに出さない。
 * Better Auth のクライアントは clientExtensionResults を抜いてサーバーに送る（returnWebAuthnResponse で端末だけが受け取る）
 */

/** アプリで固定の塩。SHA-256("shopping-memos/e2ee/prf/v1")。変えると今の包みを開けなくなる */
const PRF_SALT_BASE64URL = "pBBH3grllNzIBwl_vuIaA0pnHTzR8u2AvjNH0L7oKKQ"
const PRF_BYTES = 32
const CHALLENGE_BYTES = 32

export interface AuthError {
  status?: number
  code?: string
}

/** @simplewebauthn/browser も extensions をそのまま渡すので、値はバイト列でよい。型の定義に prf がないので広げる */
function prfExtensions(): AuthenticationExtensionsClientInputs {
  const extensions = { prf: { eval: { first: fromBase64Url(PRF_SALT_BASE64URL) } } }
  return extensions as AuthenticationExtensionsClientInputs
}

/** 認証器の結果から PRF の値を取り出す。32 バイトで返ったときだけ使う（enabled などの表明は見ない） */
export function readPrfOutput(results: unknown): Bytes | null {
  const first = (results as { prf?: { results?: { first?: unknown } } } | null | undefined)?.prf?.results?.first
  let bytes: Bytes
  if (ArrayBuffer.isView(first)) {
    bytes = new Uint8Array(new Uint8Array(first.buffer, first.byteOffset, first.byteLength))
  } else if (Object.prototype.toString.call(first) === "[object ArrayBuffer]") {
    bytes = new Uint8Array((first as ArrayBuffer).slice(0))
  } else {
    return null
  }
  return bytes.length === PRF_BYTES ? bytes : null
}

interface WebAuthnResult {
  data?: unknown
  error?: AuthError | null
  webauthn?: { response?: { id?: unknown }; clientExtensionResults?: unknown }
}

function prfOf(result: WebAuthnResult | null | undefined): PasskeyPrf | null {
  const credentialId = result?.webauthn?.response?.id
  const output = readPrfOutput(result?.webauthn?.clientExtensionResults)
  return typeof credentialId === "string" && output ? { credentialId, output } : null
}

/** パスキーでログインし、PRF の値も受け取る（パスキーの確かめは 1 回） */
export async function signInWithPasskey(
  options: { autoFill?: boolean } = {}
): Promise<{ error: AuthError | null; userId: string | null; prf: PasskeyPrf | null }> {
  const result = (await authClient.signIn.passkey({
    ...options,
    extensions: prfExtensions(),
    returnWebAuthnResponse: true,
  })) as WebAuthnResult | null | undefined
  if (result?.error) return { error: result.error, userId: null, prf: null }
  const userId = (result?.data as { user?: { id?: unknown } } | null | undefined)?.user?.id
  return { error: null, userId: typeof userId === "string" ? userId : null, prf: prfOf(result) }
}

/** パスキーを登録し、返れば PRF の値も受け取る（登録では返らず、次の認証で返る提供元もある） */
export async function registerPasskey(name: string): Promise<{ error: AuthError | null; prf: PasskeyPrf | null }> {
  const result = (await authClient.passkey.addPasskey({
    name,
    extensions: prfExtensions(),
    returnWebAuthnResponse: true,
  })) as WebAuthnResult | null | undefined
  return result?.error ? { error: result.error, prf: null } : { error: null, prf: prfOf(result) }
}

export type PrfEvaluation =
  | { status: "ok"; prf: PasskeyPrf }
  /** パスキーは使えたが、PRF の値が返らなかった */
  | { status: "unsupported" }
  /** 取り消した・使えるパスキーがなかった */
  | { status: "cancelled" }

/**
 * 端末の中だけでパスキーを確かめて、PRF の値を求める（ログイン済みの解除用）。
 * challenge は端末の乱数で、結果はサーバーに送らない
 */
export async function evaluatePrf(credentialIds: readonly string[]): Promise<PrfEvaluation> {
  let credential: PublicKeyCredential | null
  try {
    credential = (await navigator.credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(CHALLENGE_BYTES)),
        allowCredentials: credentialIds.map((id) => ({ type: "public-key" as const, id: fromBase64Url(id) })),
        userVerification: "required",
        extensions: prfExtensions(),
      },
    })) as PublicKeyCredential | null
  } catch {
    return { status: "cancelled" }
  }
  if (!credential) return { status: "cancelled" }
  const output = readPrfOutput(credential.getClientExtensionResults())
  if (!output) return { status: "unsupported" }
  return { status: "ok", prf: { credentialId: toBase64Url(new Uint8Array(credential.rawId)), output } }
}
