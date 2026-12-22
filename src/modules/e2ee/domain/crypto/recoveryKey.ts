import { randomBytes, sha256, type Bytes } from "./bytes"
import { RECOVERY_SECRET_BYTES } from "./keys"

/**
 * 復旧キー（#299。design.md の D1）: 16 バイトの乱数と、打ち間違いを見つける 2 バイト（SHA-256 の先頭）を
 * Crockford の base32 にした 29 文字。4 文字ずつ `-` で区切って見せる
 */

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
const CHECK_BYTES = 2
const TOTAL_BYTES = RECOVERY_SECRET_BYTES + CHECK_BYTES
const TOTAL_CHARS = Math.ceil((TOTAL_BYTES * 8) / 5)

/** 上位のビットから 5 ビットずつ文字にする。最後の余りのビットは 0 */
export function encodeBase32(bytes: Uint8Array): string {
  let out = ""
  let buffer = 0
  let bits = 0
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += ALPHABET[(buffer >> bits) & 31]
    }
    buffer &= (1 << bits) - 1
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31]
  return out
}

/** encodeBase32 の値を読む。文字が違うか、余りのビットが 0 でなければ null */
function decodeBase32(text: string): Bytes | null {
  const out = new Uint8Array(Math.floor((text.length * 5) / 8))
  let buffer = 0
  let bits = 0
  let index = 0
  for (const char of text) {
    const value = ALPHABET.indexOf(char)
    if (value < 0) return null
    buffer = (buffer << 5) | value
    bits += 5
    if (bits >= 8) {
      bits -= 8
      out[index++] = buffer >> bits
      buffer &= (1 << bits) - 1
    }
  }
  return buffer === 0 ? out : null
}

async function checkBytes(secret: Bytes): Promise<Bytes> {
  return (await sha256(secret)).slice(0, CHECK_BYTES)
}

/** 秘密の部分を、見せる形（4 文字ずつ区切った文字列）にする */
export async function formatRecoveryKey(secret: Bytes): Promise<string> {
  if (secret.length !== RECOVERY_SECRET_BYTES) throw new Error("復旧キーの長さが違います")
  const bytes = new Uint8Array(TOTAL_BYTES)
  bytes.set(secret)
  bytes.set(await checkBytes(secret), RECOVERY_SECRET_BYTES)
  return encodeBase32(bytes).match(/.{1,4}/g)!.join("-")
}

/** 新しい復旧キー。secret は deriveRecoveryKek に、text は画面に使う（どこにも保存しない） */
export async function generateRecoveryKey(): Promise<{ secret: Bytes; text: string }> {
  const secret = randomBytes(RECOVERY_SECRET_BYTES)
  return { secret, text: await formatRecoveryKey(secret) }
}

/**
 * 入力された文字をそろえる。全角・小文字・区切り（空白と `-`。日本語入力で入る横棒 `−`・`ー` なども）の違いと、
 * 見まちがえやすい文字（O→0、I・L→1）は直す
 */
function normalizeRecoveryText(input: string): string {
  return input
    .normalize("NFKC")
    .toUpperCase()
    .replace(/[\s\p{Pd}\u2212\u30FC]/gu, "")
    .replaceAll("O", "0")
    .replace(/[IL]/g, "1")
}

/** 控えたことの確かめで打ってもらう文字の数（区切りは数えない） */
export const RECOVERY_CONFIRM_CHARS = 4

/** 控えたことの確かめ: 入力が復旧キーの最後の 4 文字か */
export function matchesRecoveryKeyEnd(input: string, recoveryKey: string): boolean {
  const typed = normalizeRecoveryText(input)
  return typed.length === RECOVERY_CONFIRM_CHARS && normalizeRecoveryText(recoveryKey).endsWith(typed)
}

/**
 * 入力された復旧キーを読む（文字の違いは normalizeRecoveryText でそろえる）。
 * 打ち間違い（長さ・文字・確かめの 2 バイトが合わない）なら null
 */
export async function parseRecoveryKey(input: string): Promise<Bytes | null> {
  const text = normalizeRecoveryText(input)
  if (text.length !== TOTAL_CHARS) return null
  const bytes = decodeBase32(text)
  if (!bytes) return null
  const secret = bytes.slice(0, RECOVERY_SECRET_BYTES)
  const expected = await checkBytes(secret)
  return expected.every((byte, i) => byte === bytes[RECOVERY_SECRET_BYTES + i]) ? secret : null
}
