import type { OtpType } from "../EmailSender"
import { buildContent, type EmailContent } from "./layout"

/** OTP の有効期限（Better Auth の emailOTP の expiresIn: 300 と合わせる。A3） */
export const OTP_EXPIRES_MINUTES = 5

const OTP_PATTERN = /^\d{6}$/

const SUBJECTS: Record<OtpType, string> = {
  "sign-in": "ログインコード",
  "email-verification": "確認コード",
  "forget-password": "確認コード",
  "change-email": "確認コード",
}

const LOGIN_PARAGRAPHS = [
  "買い物メモのログイン画面に、次のコードを入力してください。",
  `有効期限は ${OTP_EXPIRES_MINUTES} 分です。コードはほかの人に教えないでください。`,
  "心当たりがない場合は、このメールを無視してください。コードを入力しなければ、ログインされることはありません。",
]

/** 頼んだ人とは別の人のアドレスに届くことがあるので、コードを聞き出されないように書く（#462） */
const CHANGE_EMAIL_PARAGRAPHS = [
  "買い物メモの「メールアドレスを変更」の画面に、次のコードを入力してください。このアドレスが、ログイン用のメールアドレスになります。",
  `有効期限は ${OTP_EXPIRES_MINUTES} 分です。`,
  "あなたが頼んだものでなければ、コードをだれにも教えないでください。このメールは無視してください。",
]

/**
 * OTP のメール（設計書「OTP メールテンプレート」）
 *
 * コードと有効期限だけを書き、リンクは入れない（フィッシングのメールと区別しやすくする）。
 * 件名にはコードを入れない（通知のプレビューに出さない）
 */
export function renderOtpEmail({ otp, type }: { otp: string; type: OtpType }): EmailContent {
  if (!OTP_PATTERN.test(otp)) {
    throw new Error("OTP は 6 桁の数字にしてください")
  }
  return buildContent(SUBJECTS[type], type === "change-email" ? CHANGE_EMAIL_PARAGRAPHS : LOGIN_PARAGRAPHS, otp)
}
