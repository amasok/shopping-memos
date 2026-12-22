import { hasDbError, safeErrorSummary } from "@/infrastructure/logging/safeErrorSummary"

/**
 * Better Auth のログの出し方（#313）
 *
 * 既定の logger はエラーのオブジェクトをそのまま console に渡す。DB のエラーは params に平文
 * （auth_verifications のメールアドレス・auth_sessions の IP など）を持つので、文字列の要約にしてから出す。
 * オブジェクトは中の値を出さず、項目の名前だけを出す
 */

const EMAIL = /[^\s@<>"'(),:;=]+@[^\s@<>"'(),:;=]+/g

const maskEmails = (text: string) => text.replace(EMAIL, "<email>")

function describe(value: unknown): string {
  if (typeof value === "string") {
    // ライブラリは e.message だけを渡すこともある。DB のエラーのメッセージは SQL と params を含む
    return hasDbError({ message: value }) || value.includes("params:") ? "(DB のエラー)" : maskEmails(value)
  }
  if (value instanceof Error || hasDbError(value)) return maskEmails(safeErrorSummary(value))
  if (value && typeof value === "object") return `{${Object.keys(value).join(", ")}}`
  return String(value)
}

export type AuthLogLevel = "debug" | "info" | "warn" | "error"

/** betterAuth の logger.log に渡す */
export function writeAuthLog(level: AuthLogLevel, message: unknown, ...args: unknown[]): void {
  const line = `[auth] ${[message, ...args].map(describe).filter(Boolean).join(" ")}`
  if (level === "error") console.error(line)
  else if (level === "warn") console.warn(line)
  else console.info(line)
}
