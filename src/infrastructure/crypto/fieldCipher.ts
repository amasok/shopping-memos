import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import type { FieldKeyring } from "./keyring"

/**
 * 列の値の暗号化（#297 の design D2・D3）
 *
 * - 方式: AES-256-GCM、IV は 12 バイトの乱数、タグは 16 バイト。平文は UTF-8
 * - 暗号文: `s1.<鍵の版>.<base64url(IV ‖ 暗号文 ‖ タグ)>`
 * - AAD: `shopping-memos:<テーブル>.<列>`。ある列の暗号文を別の列に移しても復号できない
 *
 * エラーの文言に値・鍵は入れない
 */

const SCHEME = "s1"
const IV_BYTES = 12
const TAG_BYTES = 16
const ENVELOPE_PATTERN = /^s1\.([1-9][0-9]*)\.([A-Za-z0-9_-]+)$/

/**
 * isEnvelope と同じ判定を PostgreSQL の正規表現（`~`）で書いたもの（書き戻しの絞り込み。backfill.ts）。
 * 本体が base64url の 38 文字以上 ⇔ 戻すと 28 バイト（IV 12 ＋ タグ 16）以上。
 * isEnvelope を変えたら、これも変える（__tests__ で両方が同じ答えになることを確かめる）
 */
export const ENVELOPE_SQL_PATTERN = "^s1\\.[1-9][0-9]*\\.[A-Za-z0-9_-]{38,}$"

/** 暗号文の形なのに復号できない（鍵の版がない・タグが合わない）。値は持たない */
export class FieldDecryptError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "FieldDecryptError"
  }
}

/** AAD の文字列（テーブル名と列名は SQL の名前） */
export function fieldAad(table: string, column: string): string {
  return `shopping-memos:${table}.${column}`
}

/**
 * 暗号文の形か（`s1.<版>.<base64url>` で、本体を戻すと 28 バイト（IV 12 ＋ タグ 16）以上）。
 * 読み出し・書き込み・書き戻しのすべてで、この関数だけで決める
 */
export function isEnvelope(value: string): boolean {
  const match = ENVELOPE_PATTERN.exec(value)
  if (!match) return false
  return Buffer.from(match[2], "base64url").length >= IV_BYTES + TAG_BYTES
}

/** 有効な版の鍵で暗号化する */
export function encryptField(plaintext: string, aad: string, keyring: FieldKeyring): string {
  const key = keyring.keys.get(keyring.activeVersion)
  if (!key) throw new FieldDecryptError("有効な版の鍵がありません")
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES })
  cipher.setAAD(Buffer.from(aad, "utf8"))
  const body = Buffer.concat([iv, cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()])
  return `${SCHEME}.${keyring.activeVersion}.${body.toString("base64url")}`
}

/** 暗号文の版（暗号文の形でなければ null） */
export function envelopeVersion(value: string): number | null {
  if (!isEnvelope(value)) return null
  return Number(ENVELOPE_PATTERN.exec(value)![1])
}

/**
 * 暗号文を復号する。暗号文の形でない・鍵の版がない・タグ（AAD を含む）が合わないときは FieldDecryptError
 */
export function decryptField(envelope: string, aad: string, keyring: FieldKeyring): string {
  const match = ENVELOPE_PATTERN.exec(envelope)
  if (!match || !isEnvelope(envelope)) throw new FieldDecryptError("暗号文の形ではありません")
  const key = keyring.keys.get(Number(match[1]))
  if (!key) throw new FieldDecryptError("暗号文の版の鍵がありません")
  const body = Buffer.from(match[2], "base64url")
  // base64url として正しくない本体（余分な文字）は、戻した値が元の文字列と合わない
  if (body.toString("base64url") !== match[2]) throw new FieldDecryptError("暗号文の本体が正しくありません")
  const iv = body.subarray(0, IV_BYTES)
  const tag = body.subarray(body.length - TAG_BYTES)
  const data = body.subarray(IV_BYTES, body.length - TAG_BYTES)
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES })
    decipher.setAAD(Buffer.from(aad, "utf8"))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8")
  } catch {
    throw new FieldDecryptError("暗号文を復号できません")
  }
}
