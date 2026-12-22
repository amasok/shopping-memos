import { DEFAULT_PASSKEY_NAME } from "@/shared/schemas/passkey"

/**
 * パスキーの規則の純粋関数（#61 A5。change 61-a5-passkey の design の D5・D10）
 * Better Auth・Drizzle を import しない
 */

/** パスキーの追加・削除に求める「直近のログイン」の長さ（サーバーの session.freshAge と同じ） */
export const SESSION_FRESH_AGE_SECONDS = 600
/** 直近のログインでないセッションを断るときの符号 */
export const SESSION_NOT_FRESH = "SESSION_NOT_FRESH"

/**
 * セッションを作ってから 600 秒未満か。作った時刻がない・読めないときは古い扱いにする。
 * 画面ではボトムシートを出すかどうかにだけ使う（追加・削除の可否はサーバーの SESSION_NOT_FRESH で決まる）
 */
export function isSessionFresh(
  createdAt: Date | string | null | undefined,
  now: Date | number = Date.now()
): boolean {
  if (createdAt == null) return false
  const created = new Date(createdAt).getTime()
  if (Number.isNaN(created)) return false
  const nowMs = typeof now === "number" ? now : now.getTime()
  return nowMs - created < SESSION_FRESH_AGE_SECONDS * 1000
}

/**
 * 端末の種類からパスキーの名前を決める。iPadOS は Macintosh の UA を名乗るので、タッチに対応していれば iPad とみる
 * （maxTouchPoints は navigator.maxTouchPoints）
 */
export function passkeyNameFromUserAgent(userAgent: string, maxTouchPoints = 0): string {
  if (/iPhone/.test(userAgent)) return "iPhone"
  if (/iPad/.test(userAgent)) return "iPad"
  if (/Macintosh/.test(userAgent) && maxTouchPoints > 1) return "iPad"
  if (/Android/.test(userAgent)) return "Android"
  if (/Windows/.test(userAgent)) return "Windows"
  if (/Macintosh|Mac OS X/.test(userAgent)) return "Mac"
  return DEFAULT_PASSKEY_NAME
}
