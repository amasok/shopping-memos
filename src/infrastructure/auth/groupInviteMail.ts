import { eq } from "drizzle-orm"
import { after } from "next/server"
import { db } from "@/infrastructure/db/drizzle/client"
import { users } from "@/infrastructure/db/drizzle/schema"
import { errorKind, safeErrorSummary } from "@/infrastructure/logging/safeErrorSummary"
import type { SendInviteMail } from "@/modules/e2ee/application/services/GroupInviteService"
import { inviterDisplayName } from "@/modules/e2ee/domain/groupInvite"
import { OtpEventRepository } from "@/modules/identity/infrastructure/OtpEventRepository"
import { normalizeEmail } from "@/shared/schemas/email"
import type { GroupInviteMailResult } from "@/shared/schemas/groupInvites"
import { createEmailSender, EmailSendError, resolveEmailConfig, type EmailSender } from "./email"
import { resolveAuthEnv } from "./env"
import { createUserNotifier } from "./userNotifier"

/** 応答までの時間の下限。送信サービスの応答は、ふつうこれより早い */
const MIN_RESPONSE_MS = 1_000

export interface GroupInviteMailerDeps {
  otpEvents: Pick<OtpEventRepository, "guardGroupInvite">
  emailSender: Pick<EmailSender, "sendNotice">
  findInviter: (userId: string) => Promise<{ name: string | null; email: string } | null>
  /** 送信数の監視（送った後に呼ぶ。投げない） */
  checkSendVolume: () => Promise<void>
  /** 要求の Host ではなく、設定の値 */
  appUrl: string
  wait?: (ms: number) => Promise<void>
}

/**
 * グループの招待のメールを、回数の上限を確かめてから送る（#300。design-invite.md）。失敗しても投げない。
 * 宛先の上限に当たったときは、送ったときと同じ応答を返す。かかる時間でも見分けられないよう、どの結果にも同じ下限を付ける
 */
export function createGroupInviteMailer(deps: GroupInviteMailerDeps): SendInviteMail {
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

  async function send({ inviterId, to, ip }: Parameters<SendInviteMail>[0]): Promise<GroupInviteMailResult> {
    try {
      const inviter = await deps.findInviter(inviterId)
      const inviterEmail = normalizeEmail(inviter?.email)
      if (!inviter || !inviterEmail) return "failed"
      const decision = await deps.otpEvents.guardGroupInvite({ inviter: inviterEmail, recipient: to, ip })
      if (decision === "unavailable") return "unavailable"
      if (decision === "silent") return "sent"
      await deps.emailSender.sendNotice({
        to,
        notice: { kind: "group-invite", inviterName: inviterDisplayName(inviter.name), appUrl: deps.appUrl },
      })
      await deps.checkSendVolume()
      return "sent"
    } catch (error) {
      // EmailSendError の文は決まったもので、宛先を含まない。ほかのエラーは種類だけにする
      const summary = error instanceof EmailSendError ? safeErrorSummary(error) : errorKind(error)
      console.error(`[auth] グループの招待のメールの送信に失敗しました: ${summary}`)
      return "failed"
    }
  }

  return async (input) => {
    const [result] = await Promise.all([send(input), wait(MIN_RESPONSE_MS)])
    return result
  }
}

let mailer: SendInviteMail | undefined

/** 最初に使うときに作る（モジュールの読み込みで環境変数を確かめると `next build` が落ちるため） */
function getMailer(): SendInviteMail {
  if (mailer) return mailer
  const { baseURL, otpEventHmacKey } = resolveAuthEnv(process.env)
  const emailSender = createEmailSender()
  const otpEvents = new OtpEventRepository(db, otpEventHmacKey)
  const notifier = createUserNotifier({
    emailSender,
    otpEvents,
    alertEmail: resolveEmailConfig(process.env).alertEmail,
    runInBackground: (task) => {
      try {
        after(task)
      } catch {
        // リクエストの外では待たずに流す（失敗は notifier がログに出す）
      }
    },
  })
  mailer = createGroupInviteMailer({
    otpEvents,
    emailSender,
    findInviter: async (userId) => {
      const [user] = await db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, userId))
      return user ?? null
    },
    checkSendVolume: () => notifier.runDetached("送信数の確認", notifier.checkSendVolume),
    appUrl: baseURL,
  })
  return mailer
}

/** 送信の設定が欠けていても投げない（招待はもう保存してあり、相手の画面に出る） */
export const sendGroupInviteMail: SendInviteMail = async (input) => {
  try {
    return await getMailer()(input)
  } catch (error) {
    console.error(`[auth] グループの招待のメールを用意できませんでした: ${errorKind(error)}`)
    return "failed"
  }
}
