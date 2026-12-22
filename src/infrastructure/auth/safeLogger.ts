import { hasDbError, safeErrorSummary } from "@/infrastructure/logging/safeErrorSummary"

/**
 * Better Auth のログの出し方（#313）
 *
 * 既定の logger はエラーのオブジェクトをそのまま console に渡す。DB のエラーは params に平文
 * （auth_verifications のメールアドレス・auth_sessions の IP など）を持つので、文字列の要約にしてから出す。
 * オブジェクトは中の値を出さず、項目の名前だけを出す
 */

/**
 * 1 つの引数から出す長さの上限。ライブラリはログインなしの要求の値（callbackURL など）を長さの上限なしで渡すので、
 * 正規表現にかける前に切り詰める
 */
const MAX_LENGTH = 1000
// 量指定子に上限を付ける（"@" のない長い文字列で、長さの 2 乗の時間がかからないように）
const EMAIL = /[^\s@<>"'(),:;=]{1,256}@[^\s@<>"'(),:;=]{1,256}/g
// 改行と制御文字（C0・DEL・C1・行区切り）。ログの行を偽れないように空白にする
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g

function sanitize(text: string): string {
  // DB のエラーのメッセージは SQL と params を含む。ライブラリが e.message だけを渡すことも、別のエラーで包むこともある。
  // 切り詰めで判定から漏れないように、先に全体を見る
  if (text.includes("Failed query") || text.includes("params:")) return "(DB のエラー)"
  const short = text.slice(0, MAX_LENGTH).replace(CONTROL, " ").replace(EMAIL, "<email>")
  return text.length > MAX_LENGTH ? `${short}…` : short
}

function describe(value: unknown): string {
  if (typeof value === "string") return sanitize(value)
  if (value instanceof Error || hasDbError(value)) return sanitize(safeErrorSummary(value))
  if (value && typeof value === "object") return sanitize(`{${Object.keys(value).join(", ")}}`)
  return sanitize(String(value))
}

export type AuthLogLevel = "debug" | "info" | "warn" | "error"

/** betterAuth の logger.log に渡す */
export function writeAuthLog(level: AuthLogLevel, message: unknown, ...args: unknown[]): void {
  const line = `[auth] ${[message, ...args].map(describe).filter(Boolean).join(" ")}`
  if (level === "error") console.error(line)
  else if (level === "warn") console.warn(line)
  else console.info(line)
}
