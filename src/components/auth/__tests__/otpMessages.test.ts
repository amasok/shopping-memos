// @vitest-environment node
import { describe, it, expect } from "vitest"
import { LOGIN_MESSAGES, otpErrorMessage, passkeyAddErrorMessage, passkeyLoginErrorMessage } from "../otpMessages"

describe("ログイン画面のエラーの文言（#61 A3a 4.3）", () => {
  it.each([
    [{ status: 400, code: "INVALID_OTP" }, "コードが正しくありません"],
    [{ status: 400, code: "OTP_EXPIRED" }, "コードの有効期限が切れました。再送信してください"],
    [{ status: 403, code: "TOO_MANY_ATTEMPTS" }, "コードの有効期限が切れました。再送信してください"],
    [{ status: 403, code: "OTP_LOCKED" }, "しばらく時間をおいてからお試しください"],
    [{ status: 429, code: "RATE_LIMITED" }, "しばらく時間をおいてからお試しください"],
    [{ status: 429 }, "しばらく時間をおいてからお試しください"],
    [{ status: 403, code: "TURNSTILE_FAILED" }, LOGIN_MESSAGES.botCheckFailed],
    [{ status: 403, code: "TURNSTILE_CHALLENGE_REQUIRED" }, "確認のため、下の確認を完了してから送信してください"],
    [{ status: 400, code: "INVALID_EMAIL" }, "メールアドレスの形式が正しくありません"],
    [{ status: 500 }, LOGIN_MESSAGES.unknown],
    [null, LOGIN_MESSAGES.unknown],
  ])("%o は「%s」", (error, message) => {
    expect(otpErrorMessage(error)).toBe(message)
  })

  it("どの文言にも登録の有無が分かる言葉はない", () => {
    for (const message of Object.values(LOGIN_MESSAGES)) {
      expect(message).not.toMatch(/未登録|登録されていない|存在しない|見つかりません/)
    }
  })
})

describe("パスキーのログインのエラーの文言（#61 A5b 5.1。design の D7）", () => {
  it.each([
    [{ status: 401, code: "PASSKEY_NOT_FOUND" }, "このパスキーは使えません。メールのコードでログインしてください"],
    [{ status: 429 }, "しばらく時間をおいてからお試しください"],
    [{ status: 429, code: "RATE_LIMITED" }, "しばらく時間をおいてからお試しください"],
    [{ status: 400, code: "ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY" }, "パスキーでのログインを中止しました。メールでログインできます"],
    [{ status: 400, code: "ERROR_CEREMONY_ABORTED" }, "パスキーでのログインを中止しました。メールでログインできます"],
    [{ status: 400, code: "AUTH_CANCELLED" }, "パスキーでのログインを中止しました。メールでログインできます"],
    [{ status: 401, code: "AUTHENTICATION_FAILED" }, "パスキーでのログインを中止しました。メールでログインできます"],
    [{ status: 500 }, "パスキーでのログインを中止しました。メールでログインできます"],
    [null, "パスキーでのログインを中止しました。メールでログインできます"],
  ])("%o は「%s」", (error, message) => {
    expect(passkeyLoginErrorMessage(error)).toBe(message)
  })
})

describe("パスキーの登録のエラーの文言（#61 A5。design の D6）", () => {
  it.each([
    ["ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED", "この端末のパスキーはもう登録されています"],
    ["PASSKEY_LIMIT", "パスキーの登録の上限に達しました。しばらく時間をおいてください"],
    ["PASSKEY_CHANGE_LIMIT", "パスキーの登録の上限に達しました。しばらく時間をおいてください"],
    ["ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY", "パスキーの登録を中止しました"],
    [undefined, "パスキーの登録を中止しました"],
  ])("%s は「%s」", (code, message) => {
    expect(passkeyAddErrorMessage(code)).toBe(message)
  })
})
