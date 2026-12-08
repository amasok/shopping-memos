/**
 * ログイン画面の文言（#61 A3a 4.3。specs の文言と design の「本体の実装」のエラーのコード）
 *
 * 登録の有無が分かる言葉（「未登録」など）は出さない
 */
export const LOGIN_MESSAGES = {
  offline: "オフラインのためログインできません",
  invalidOtp: "コードが正しくありません",
  expired: "コードの有効期限が切れました。再送信してください",
  rateLimited: "しばらく時間をおいてからお試しください",
  botCheckFailed: "確認に失敗しました。ページを読み込み直してから、もう一度お試しください",
  /** 狙われたアドレスの対話型のチャレンジ（#61 A3b） */
  challenge: "確認のため、下の確認を完了してから送信してください",
  invalidEmail: "メールアドレスの形式が正しくありません",
  unknown: "エラーが発生しました。もう一度お試しください",
  migration: "ログイン方法が変わりました。以前 Google で使っていた Gmail のアドレスを入力してください",
  /** パスキー（#61 A5b。design の D7） */
  passkeyLogin: "パスキーでログイン",
  passkeyCancelled: "パスキーでのログインを中止しました。メールでログインできます",
  passkeyNotFound: "このパスキーは使えません。メールのコードでログインしてください",
  /** ログインし直すモードで、ログインの状態を取得できなかった（アドレスを固定できないので送らせない。#266） */
  sessionUnknown: "ログインの状態を確認できませんでした。通信の状態を確かめて、ページを読み込み直してください",
} as const

/** パスキーの登録の文言（#61 A5。設定画面とボトムシートで使う。design の D6・D8） */
export const PASSKEY_MESSAGES = {
  registered: "パスキーを登録しました",
  alreadyRegistered: "この端末のパスキーはもう登録されています",
  limit: "パスキーの登録の上限に達しました。しばらく時間をおいてください",
  addCancelled: "パスキーの登録を中止しました",
  /** ボトムシートからの登録で、ログインから 10 分を過ぎていた（SESSION_NOT_FRESH。#266） */
  promptSessionNotFresh: "ログインから時間がたったため、ここでは登録できません。ログインし直してから、設定画面で追加できます",
} as const

export interface AuthErrorLike {
  status?: number
  code?: string
}

/** Better Auth のクライアントのエラー（status・code）を文言にする */
export function otpErrorMessage(error: AuthErrorLike | null | undefined): string {
  if (!error) return LOGIN_MESSAGES.unknown
  switch (error.code) {
    case "INVALID_OTP":
      return LOGIN_MESSAGES.invalidOtp
    case "OTP_EXPIRED":
    case "TOO_MANY_ATTEMPTS":
      return LOGIN_MESSAGES.expired
    case "OTP_LOCKED":
    case "RATE_LIMITED":
      return LOGIN_MESSAGES.rateLimited
    case "TURNSTILE_FAILED":
      return LOGIN_MESSAGES.botCheckFailed
    case "TURNSTILE_CHALLENGE_REQUIRED":
      return LOGIN_MESSAGES.challenge
    case "INVALID_EMAIL":
      return LOGIN_MESSAGES.invalidEmail
  }
  if (error.status === 429) return LOGIN_MESSAGES.rateLimited
  return LOGIN_MESSAGES.unknown
}

/**
 * パスキーのログインのエラーを文言にする（#61 A5b。design の D7）。
 * サーバーにないパスキー・429 のほかは、取り消し・中止・失敗をまとめて「中止しました」にする
 */
export function passkeyLoginErrorMessage(error: AuthErrorLike | null | undefined): string {
  if (error?.code === "PASSKEY_NOT_FOUND") return LOGIN_MESSAGES.passkeyNotFound
  if (error?.status === 429 || error?.code === "RATE_LIMITED") return LOGIN_MESSAGES.rateLimited
  return LOGIN_MESSAGES.passkeyCancelled
}

/** パスキーの登録のエラーのコードを文言にする（#61 A5。design の D6） */
export function passkeyAddErrorMessage(code: string | undefined): string {
  if (code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED") return PASSKEY_MESSAGES.alreadyRegistered
  if (code === "PASSKEY_LIMIT" || code === "PASSKEY_CHANGE_LIMIT") return PASSKEY_MESSAGES.limit
  return PASSKEY_MESSAGES.addCancelled
}
