/**
 * 開いている認証の API の表（#388）。route の許可リスト（allowedAuthPaths）と、
 * Better Auth の rateLimit の customRules（authRateLimitRules）を、どちらもここから作る。
 * ここにないパスは route が 404 にする
 */

export const SEND_OTP_PATH = "/email-otp/send-verification-otp"
export const SIGN_IN_OTP_PATH = "/sign-in/email-otp"

/** パスキーの API（#61 A5 の D4）。名前の変更（/passkey/update-passkey）は開かない */
export const PASSKEY_PATHS = {
  generateRegisterOptions: "/passkey/generate-register-options",
  verifyRegistration: "/passkey/verify-registration",
  generateAuthenticateOptions: "/passkey/generate-authenticate-options",
  verifyAuthentication: "/passkey/verify-authentication",
  listPasskeys: "/passkey/list-user-passkeys",
  deletePasskey: "/passkey/delete-passkey",
} as const

interface AuthApi {
  path: string
  method: "GET" | "POST"
  /**
   * IP ごとの 1 分の上限（D4）。24 時間の上限とユーザーごとの上限は otp_events で数える。
   * - "default": 個別の上限を置かず、Better Auth の既定の上限を使う
   * - "unlimited": 数えない
   */
  perMinute: number | "default" | "unlimited"
}

const BASE_APIS: readonly AuthApi[] = [
  // セッションの取得は Cookie を読むだけ（トークンは推測できない長さ）なので数えない。
  // 画面はフォーカスのたびなどに呼ぶので、IP が取れないとき（共有のキー）に枠を使い切ると、ログインしていない扱いになる
  { path: "/get-session", method: "GET", perMinute: "unlimited" },
  { path: SEND_OTP_PATH, method: "POST", perMinute: 3 },
  { path: SIGN_IN_OTP_PATH, method: "POST", perMinute: 10 },
  { path: "/sign-out", method: "POST", perMinute: "default" },
  // すべての端末からログアウト（#61 A4。有効なセッションが要る。ユーザーの更新の /update-user は開かない）
  { path: "/revoke-sessions", method: "POST", perMinute: "default" },
]

const PASSKEY_APIS: readonly AuthApi[] = [
  { path: PASSKEY_PATHS.generateRegisterOptions, method: "GET", perMinute: 10 },
  // ログイン画面を開くたびに Conditional UI が呼ぶ
  { path: PASSKEY_PATHS.generateAuthenticateOptions, method: "GET", perMinute: 20 },
  { path: PASSKEY_PATHS.listPasskeys, method: "GET", perMinute: "default" },
  { path: PASSKEY_PATHS.verifyRegistration, method: "POST", perMinute: 10 },
  { path: PASSKEY_PATHS.verifyAuthentication, method: "POST", perMinute: 10 },
  { path: PASSKEY_PATHS.deletePasskey, method: "POST", perMinute: 10 },
]

/** 許可リスト（メソッドごとのパス）。パスキーの API は有効なときだけ */
export function allowedAuthPaths(passkeyEnabled: boolean): Readonly<Record<string, readonly string[]>> {
  const apis = passkeyEnabled ? [...BASE_APIS, ...PASSKEY_APIS] : BASE_APIS
  const pathsOf = (method: AuthApi["method"]) => apis.filter((api) => api.method === method).map((api) => api.path)
  return { GET: pathsOf("GET"), POST: pathsOf("POST") }
}

/** Better Auth の rateLimit.customRules。"default" のパスは入れない（入れなければ既定の上限になる） */
export function authRateLimitRules(): Record<string, { window: number; max: number } | false> {
  const rules: Record<string, { window: number; max: number } | false> = {}
  for (const { path, perMinute } of [...BASE_APIS, ...PASSKEY_APIS]) {
    if (perMinute === "default") continue
    rules[path] = perMinute === "unlimited" ? false : { window: 60, max: perMinute }
  }
  return rules
}
