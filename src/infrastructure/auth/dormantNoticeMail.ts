import { db } from "@/infrastructure/db/drizzle/client"
import { safeErrorSummary } from "@/infrastructure/logging/safeErrorSummary"
import type { DormantNoticeSender } from "@/modules/e2ee/application/dormantPurge"
import { OtpEventRepository } from "@/modules/identity/infrastructure/OtpEventRepository"
import { createEmailSender, resolveEmailConfig, type EmailSender } from "./email"
import { resolveAuthEnv } from "./env"
import { createUserNotifier } from "./userNotifier"

export interface DormantNoticeMailerDeps {
  emailSender: Pick<EmailSender, "sendNotice">
  /** EMAIL_RECIPIENT_ALLOWLIST。リスト外の宛先は、送らずに失敗にする */
  allowlist?: ReadonlySet<string>
  recordSent: (email: string) => Promise<void>
  checkSendVolume: () => Promise<void>
}

/**
 * 期限で消す前の知らせのメール（#299 の段階 6）。
 * 知らせずに消さないよう、送れなければ投げる（ほかの通知のように、失敗を握って先へ進まない）
 */
export function createDormantNoticeMailer(deps: DormantNoticeMailerDeps): DormantNoticeSender {
  return {
    async send(email, purgeAfter) {
      // 送信の部品は、リスト外の宛先を送ったように見せる（withRecipientAllowlist）
      if (deps.allowlist && !deps.allowlist.has(email)) throw new Error("許可リストにない宛先です")
      await deps.emailSender.sendNotice({ to: email, notice: { kind: "dormant-purge", purgeAfter } })
    },
    async countSent(email) {
      try {
        await deps.recordSent(email)
        await deps.checkSendVolume()
      } catch (error) {
        console.error(`[auth] 期限で消す前の知らせの記録か送信数の確認に失敗しました: ${safeErrorSummary(error)}`)
      }
    },
  }
}

/** 環境変数から作る。送信の設定が欠けていれば投げる */
export function dormantNoticeMailer(): DormantNoticeSender {
  const { allowlist, alertEmail } = resolveEmailConfig(process.env)
  const emailSender = createEmailSender()
  const otpEvents = new OtpEventRepository(db, resolveAuthEnv(process.env).otpEventHmacKey)
  const { checkSendVolume } = createUserNotifier({ emailSender, otpEvents, alertEmail })
  return createDormantNoticeMailer({
    emailSender,
    allowlist,
    recordSent: (email) => otpEvents.recordPasskeyNotified(email),
    checkSendVolume,
  })
}
