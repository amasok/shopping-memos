import { eq } from "drizzle-orm"
import { after } from "next/server"
import { db } from "@/infrastructure/db/drizzle/client"
import { users } from "@/infrastructure/db/drizzle/schema"
import { safeErrorSummary } from "@/infrastructure/logging/safeErrorSummary"
import { OtpEventRepository } from "@/modules/identity/infrastructure/OtpEventRepository"
import { normalizeEmail } from "@/shared/schemas/email"
import { createEmailSender, resolveEmailConfig, type EmailNotice, type SendOtpInput } from "./email"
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

async function findEmailOf(userId: string): Promise<string | null> {
  const [user] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId)).limit(1)
  return normalizeEmail(user?.email)
}

/** 済んだ変更の後に呼ぶので、失敗しても投げない（ログに出すだけ） */
async function withoutThrowing(label: string, work: () => Promise<void>): Promise<void> {
  try {
    await work()
  } catch (error) {
    console.error(`[auth] ${label}を送れませんでした: ${safeErrorSummary(error)}`)
  }
}

/** 利用者に通知のメールを送る（認証の API の外から使う。#299）。宛先は送るときにだけ復号して使う。失敗しても投げない */
export async function notifyUserById(userId: string, label: string, notice: EmailNotice): Promise<void> {
  await withoutThrowing(label, () => getNotifier().notifyUser(label, () => findEmailOf(userId), notice))
}

/** 何人かの利用者に、同じ通知を 1 人 1 通ずつ順に送る（#360）。失敗しても投げない */
export async function notifyUsersById(userIds: readonly string[], label: string, notice: EmailNotice): Promise<void> {
  const findEmails = userIds.map((userId) => () => findEmailOf(userId))
  await withoutThrowing(label, () => getNotifier().notifyUsers(label, findEmails, notice))
}

/** 変える・消す前に読んでおいたアドレスに通知を送る（退会の完了。#360、アドレスの変更。#462）。失敗しても投げない */
export async function notifyByEmail(email: string, label: string, notice: EmailNotice): Promise<void> {
  await withoutThrowing(label, () => getNotifier().notifyUser(label, async () => normalizeEmail(email), notice))
}

/** ログイン中の利用者が入れたアドレスにコードを送る（#462）。失敗しても投げない */
export async function sendCodeByEmail(email: string, label: string, code: Omit<SendOtpInput, "to">): Promise<void> {
  await withoutThrowing(label, () => getNotifier().sendCode(label, email, code))
}
