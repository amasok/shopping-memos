/**
 * メールの送信（#61 A1。docs/features/passkey-email-auth.md の「### 3. メール送信サービス」）
 *
 * 送信サービス（Resend）から切り離し、開発・E2E では差し替える。
 * 実装: ResendEmailSender / ConsoleEmailSender / TestMailboxEmailSender。選び方は createEmailSender（index.ts）
 */

/** Better Auth の emailOTP の sendVerificationOTP が渡す type。change-email は、設定でアドレスを変えるコード（#462）にも使う */
export type OtpType = "sign-in" | "email-verification" | "forget-password" | "change-email"

/** OTP 以外の通知 */
export type EmailNotice =
  /** パスキーが登録された（name は利用者が付けた名前。なければ省略） */
  | { kind: "passkey-added"; passkeyName?: string }
  /** パスキーが削除された */
  | { kind: "passkey-removed"; passkeyName?: string }
  /** 暗号化の鍵の包みが変わった（#299）。パスキーで鍵を開けるようにした・開けないようにした・復旧キーを作り直した */
  | { kind: "e2ee-passkey-added" }
  | { kind: "e2ee-passkey-removed" }
  | { kind: "e2ee-recovery-replaced" }
  /** 暗号化の鍵を準備した（新しい鍵の組ができた） */
  | { kind: "e2ee-keys-created" }
  /** 個人のデータを消して作り直す申し込み・その取り消し・実行 */
  | { kind: "e2ee-reset-requested"; executeAfter: Date }
  | { kind: "e2ee-reset-cancelled" }
  | { kind: "e2ee-reset-executed" }
  /** 退会（#360）の申し込み・取り消し・延期・完了 */
  | { kind: "account-deletion-requested"; executeAfter: Date }
  | { kind: "account-deletion-cancelled" }
  | { kind: "account-deletion-postponed"; executeAfter: Date }
  | { kind: "account-deletion-executed" }
  /** 鍵を持つ最後のメンバーの退会で、グループのデータを読めなくなりうる（#360）。残るメンバーに送るので、だれの・どのグループかは入れない */
  | { kind: "group-key-loss"; executeAfter: Date }
  /** 来なくなった人の、暗号化されていない個人のデータを期限で消す（#299 の段階 6）。30 日前と 7 日前で同じ文 */
  | { kind: "dormant-purge"; purgeAfter: Date }
  /** 外部のエージェントのトークンが発行された（#304）。利用者が付けた名前は入れない */
  | { kind: "mcp-token-created" }
  /** ログイン用のアドレスが変わった（#462）。変える前のアドレスに送る。新しいアドレスは入れない */
  | { kind: "email-changed"; changedAt: Date }
  /** グループに招待された（#300）。登録していない人にも送る。inviterName は inviterDisplayName を通したもの */
  | { kind: "group-invite"; inviterName: string; appUrl: string }
  /** OTP のログインを一時的に制限した（ロック・チャレンジ必須の段階に入った） */
  | { kind: "otp-locked" }
  /** 管理者向け: 1 日の送信数がしきい値を超えた */
  | { kind: "otp-alert"; sentCount: number; threshold: number }

export interface SendOtpInput {
  /** 正規化済みのアドレス（normalizeEmail を通したもの） */
  to: string
  /** 6 桁の数字 */
  otp: string
  type: OtpType
}

export interface SendNoticeInput {
  to: string
  notice: EmailNotice
}

export interface EmailSender {
  sendOtp(input: SendOtpInput): Promise<void>
  sendNotice(input: SendNoticeInput): Promise<void>
}

/** 送信サービスへの送信に失敗した。API キー・本文・コードはメッセージに含めない */
export class EmailSendError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message)
    this.name = "EmailSendError"
  }
}
