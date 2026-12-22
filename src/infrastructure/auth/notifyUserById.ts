import { eq } from "drizzle-orm"
import { after } from "next/server"
import { db } from "@/infrastructure/db/drizzle/client"
import { users } from "@/infrastructure/db/drizzle/schema"
import { safeErrorSummary } from "@/infrastructure/logging/safeErrorSummary"
import { OtpEventRepository } from "@/modules/identity/infrastructure/OtpEventRepository"
import { normalizeEmail } from "@/shared/schemas/email"
import { createEmailSender, resolveEmailConfig, type EmailNotice } from "./email"
import { resolveAuthEnv } from "./env"
import { createUserNotifier } from "./userNotifier"

let notifier: ReturnType<typeof createUserNotifier> | undefined

/** 最初に使うときに作る（モジュールの読み込みで環境変数を確かめると `next build` が落ちるため） */
function getNotifier() {
  notifier ??= createUserNotifier({
    emailSender: createEmailSender(),
    otpEvents: new OtpEventRepository(db, resolveAuthEnv(process.env).otpEventHmacKey),
    alertEmail: resolveEmailConfig(process.env).alertEmail,
    runInBackground: (task) => {
      try {
        after(task)
      } catch {
        // リクエストの外では待たずに流す（失敗は notifier がログに出す）
      }
    },
  })
  return notifier
}

/**
 * 利用者に通知のメールを送る（認証の API の外から使う。#299）。宛先は送るときにだけ復号して使う。
 * 済んだ変更の後に呼ぶので、失敗しても投げない（ログに出すだけ）
 */
export async function notifyUserById(userId: string, label: string, notice: EmailNotice): Promise<void> {
  try {
    await getNotifier().notifyUser(
      label,
      async () => {
        const [user] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId)).limit(1)
        return normalizeEmail(user?.email)
      },
      notice
    )
  } catch (error) {
    console.error(`[auth] ${label}を送れませんでした: ${safeErrorSummary(error)}`)
  }
}
