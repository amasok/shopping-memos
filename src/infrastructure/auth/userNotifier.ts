import { OTP_POLICY } from "@/modules/identity/domain/services/otpAbusePolicy"
import type { OtpEventRepository } from "@/modules/identity/infrastructure/OtpEventRepository"
import { safeErrorSummary } from "@/infrastructure/logging/safeErrorSummary"
import type { EmailNotice, EmailSender, SendOtpInput } from "./email"

export interface UserNotifierDeps {
  emailSender: EmailSender
  otpEvents: OtpEventRepository
  /** 送信数の監視の知らせの宛先（OTP_ALERT_EMAIL）。なければログの警告だけ */
  alertEmail?: string
  /** メールの送信を応答と切り離す（Next.js の after）。なければ送り終わるまで待つ */
  runInBackground?: (task: Promise<unknown>) => void
  now?: () => Date
}

/** 本人への通知のメールと、送信数の監視（#61 A3b・A5、#299）。認証の hooks と e2ee ルーターで共用する */
export function createUserNotifier(deps: UserNotifierDeps) {
  const now = deps.now ?? (() => new Date())

  /** 応答と切り離して動かす（runInBackground がなければ終わるまで待つ）。失敗はログに出すだけ */
  async function runDetached(label: string, work: () => Promise<void>): Promise<void> {
    const task = work().catch((error: unknown) => {
      console.error(`[auth] ${label}に失敗しました: ${safeErrorSummary(error)}`)
    })
    if (deps.runInBackground) deps.runInBackground(task)
    else await task
  }

  /** 送信数の監視（A3b）。実際に送った後に呼ぶ */
  async function checkSendVolume(): Promise<void> {
    const { alert, sentLast24h } = await deps.otpEvents.checkAlert(now())
    if (!alert) return
    console.warn(`[auth] 直近 24 時間のログインコードと通知のメールの送信が ${sentLast24h} 通になりました（しきい値 ${OTP_POLICY.alertSendsAbove} 通）`)
    const to = deps.alertEmail
    if (!to) return
    await runDetached("送信数の知らせの送信", () =>
      deps.emailSender.sendNotice({
        to,
        notice: { kind: "otp-alert", sentCount: sentLast24h, threshold: OTP_POLICY.alertSendsAbove },
      })
    )
  }

  /** 送信数の監視に数える。本人への通知を優先するので、DB のエラーで失敗しても投げない（#250） */
  async function countSend(label: string, email: string): Promise<void> {
    try {
      await deps.otpEvents.recordPasskeyNotified(email, now())
      await checkSendVolume()
    } catch (error) {
      console.error(`[auth] ${label}の記録か送信数の確認に失敗しました: ${safeErrorSummary(error)}`)
    }
  }

  async function send(label: string, findEmail: () => Promise<string | null>, notice: EmailNotice): Promise<void> {
    const email = await findEmail()
    if (!email) return
    await countSend(label, email)
    await deps.emailSender.sendNotice({ to: email, notice })
  }

  /**
   * ログイン以外のコードを送る（#462）。送信数の監視には、通知と同じように数える
   * （ログインのコードの送信に数えると、ログインのコードを試せる回数が増えてしまう）
   */
  async function sendCode(label: string, email: string, code: Omit<SendOtpInput, "to">): Promise<void> {
    await runDetached(`${label}の送信`, async () => {
      await countSend(label, email)
      await deps.emailSender.sendOtp({ to: email, ...code })
    })
  }

  /** 本人への通知。送信数の監視に数える。宛先は送るときに引く（なければ送らない） */
  async function notifyUser(label: string, findEmail: () => Promise<string | null>, notice: EmailNotice): Promise<void> {
    await runDetached(`${label}の送信`, () => send(label, findEmail, notice))
  }

  /**
   * 何人かへの同じ通知（#360）。1 人に 1 通ずつ順に送り（宛先をまとめない。送信サービスの 1 秒ごとの上限も避ける）、
   * 1 人に送れなくても次へ進む
   */
  async function notifyUsers(
    label: string,
    findEmails: readonly (() => Promise<string | null>)[],
    notice: EmailNotice
  ): Promise<void> {
    await runDetached(`${label}の送信`, async () => {
      for (const findEmail of findEmails) {
        try {
          await send(label, findEmail, notice)
        } catch (error) {
          console.error(`[auth] ${label}の送信に失敗しました: ${safeErrorSummary(error)}`)
        }
      }
    })
  }

  return { runDetached, checkSendVolume, notifyUser, notifyUsers, sendCode }
}
