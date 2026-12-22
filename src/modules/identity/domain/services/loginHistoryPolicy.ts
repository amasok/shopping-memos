/**
 * ログイン履歴（login_events）に残す値の決まり（#306 の design D5）
 *
 * 履歴に入れるのは成功したログインだけ。上限を超えたら新しい分を残さない
 * （古い行を押し出す形にすると、侵入した人がログインを繰り返して最初の記録を消せるため）
 */

const DAY = 24 * 60 * 60 * 1000

export const LOGIN_HISTORY_POLICY = {
  /** 1 人あたりの上限（windowMs あたり） */
  maxPerWindow: 50,
  windowMs: DAY,
  userAgentMaxLength: 512,
  /** 残す期間 */
  retentionMs: 90 * DAY,
} as const

/** 運営者の閲覧の記録（auth_record_views）を残す期間 */
export const AUTH_RECORD_VIEW_RETENTION_MS = 365 * DAY

export type LoginMethod = "email-otp" | "passkey" | "other"

/** IP が取れないときの値（otp_events と同じ） */
const UNKNOWN_IP = "unknown"
// 制御文字（C0・DEL・C1・行区切り）。調査のときに端末の画面に出すので、画面を操る文字を残さない
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g

/** セッションを作った認証の API のパスから、ログインの方法を決める */
export function loginMethodOf(path: string | null | undefined): LoginMethod {
  switch (path) {
    case "/sign-in/email-otp":
      return "email-otp"
    case "/passkey/verify-authentication":
      return "passkey"
    default:
      return "other"
  }
}

export function loginHistoryIp(ip: string | null | undefined): string {
  return ip || UNKNOWN_IP
}

export function loginHistoryUserAgent(userAgent: string | null | undefined): string {
  return (userAgent ?? "").slice(0, LOGIN_HISTORY_POLICY.userAgentMaxLength).replace(CONTROL, " ")
}

/** 直近 windowMs の件数が上限に達していて、新しい分を残さないか */
export function exceedsLoginHistoryLimit(recentCount: number): boolean {
  return recentCount >= LOGIN_HISTORY_POLICY.maxPerWindow
}
