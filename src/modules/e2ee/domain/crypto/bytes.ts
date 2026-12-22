/** WebCrypto に渡せるバイト列 */
export type Bytes = Uint8Array<ArrayBuffer>

/**
 * 暗号の部品の失敗。値・鍵はメッセージにも属性にも含めない
 * - format: 形・長さが合わない
 * - version: 鍵の版が違う
 * - decrypt: 鍵か AAD が違う、または書き換えられている
 */
export class E2eeCryptoError extends Error {
  constructor(readonly reason: "format" | "version" | "decrypt") {
    super(`E2EE crypto error: ${reason}`)
    this.name = "E2eeCryptoError"
  }
}

export const KEY_BYTES = 32

export function utf8(value: string): Bytes {
  // TextEncoder の戻り値の型は ArrayBufferLike なので、ArrayBuffer のものに写す
  return new Uint8Array(new TextEncoder().encode(value))
}

export function randomBytes(length: number): Bytes {
  return crypto.getRandomValues(new Uint8Array(length))
}

export function assertKeyBytes(value: Uint8Array): void {
  if (value.length !== KEY_BYTES) throw new E2eeCryptoError("format")
}

export async function sha256(value: Bytes): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", value))
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
}

/** 詰め物なしの base64url を読む。ほかの文字・あり得ない長さ・余りのビットが 0 でない値は断る */
export function fromBase64Url(value: string): Bytes {
  if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) throw new E2eeCryptoError("format")
  const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/"))
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0))
  if (toBase64Url(bytes) !== value) throw new E2eeCryptoError("format")
  return bytes
}
