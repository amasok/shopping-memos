import { isSameOriginRequest, crossOriginResponse } from "@/lib/security/origin"
import { writeAuthLog } from "./safeLogger"
import { SEND_OTP_PATH, SIGN_IN_OTP_PATH } from "./server"

/**
 * 認証の route（/api/auth/*）の入口（#61 A3a 3.2。design の D4「使わない API を閉じる」・D6）
 *
 * - 許可リストにあるパスとメソッドだけを Better Auth に渡し、ほかは 404（ライブラリが新しいパスを足しても自動では開かない）
 * - POST は、別のオリジンからなら 403（Cookie の有無にかかわらず。ログインの CSRF を防ぐ）
 * - コードの送信は、種類が sign-in 以外なら 400（hooks でも重ねて断る）
 * - パスキー（#61 A5 の D4）は、有効なときだけ登録・ログイン・一覧・削除を足す。名前の変更（/passkey/update-passkey）は開かない
 */

export const AUTH_BASE_PATH = "/api/auth"

const BASE_AUTH_PATHS = {
  GET: ["/get-session"],
  // すべての端末からログアウト（#61 A4。有効なセッションが要る。ユーザーの更新の /update-user は開かない）
  POST: [SEND_OTP_PATH, SIGN_IN_OTP_PATH, "/sign-out", "/revoke-sessions"],
} as const

const PASSKEY_AUTH_PATHS = {
  GET: ["/passkey/generate-register-options", "/passkey/generate-authenticate-options", "/passkey/list-user-passkeys"],
  POST: ["/passkey/verify-registration", "/passkey/verify-authentication", "/passkey/delete-passkey"],
} as const

/** 許可リスト（メソッドごとのパス）。パスキーの API は有効なときだけ */
export function allowedAuthPaths(passkeyEnabled: boolean): Readonly<Record<string, readonly string[]>> {
  if (!passkeyEnabled) return { GET: [...BASE_AUTH_PATHS.GET], POST: [...BASE_AUTH_PATHS.POST] }
  return {
    GET: [...BASE_AUTH_PATHS.GET, ...PASSKEY_AUTH_PATHS.GET],
    POST: [...BASE_AUTH_PATHS.POST, ...PASSKEY_AUTH_PATHS.POST],
  }
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

export interface AuthRouteDeps {
  handle: (request: Request) => Promise<Response>
  trustedOrigins: () => readonly string[]
  /** パスキーの機能が有効か（resolveAuthEnv の passkey） */
  passkeyEnabled: () => boolean
}

export function createAuthRouteHandler({ handle, trustedOrigins, passkeyEnabled }: AuthRouteDeps) {
  return async function authRoute(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url)
    const path = pathname.startsWith(`${AUTH_BASE_PATH}/`) ? pathname.slice(AUTH_BASE_PATH.length) : null
    if (!path || !allowedAuthPaths(passkeyEnabled())[request.method]?.includes(path)) {
      return jsonResponse(404, { error: "Not Found" })
    }

    if (request.method === "POST") {
      if (!isSameOriginRequest(request, trustedOrigins())) return crossOriginResponse()
      if (path === SEND_OTP_PATH) {
        const body: unknown = await request
          .clone()
          .json()
          .catch(() => null)
        if (typeof body !== "object" || body === null || (body as { type?: unknown }).type !== "sign-in") {
          return jsonResponse(400, { code: "INVALID_OTP_TYPE", message: "Invalid OTP type" })
        }
      }
    }
    try {
      return await handle(request)
    } catch (error) {
      // Better Auth の予期しないエラー（onAPIError.throw）。DB のエラーは値を含むので、要約だけを出す（#313）
      writeAuthLog("error", `${request.method} ${path} に失敗しました:`, error)
      return new Response(null, { status: 500 })
    }
  }
}
