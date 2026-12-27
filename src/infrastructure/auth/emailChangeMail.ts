import { createHmac, hkdfSync } from "node:crypto"
import type { EmailChangeCodeInput } from "@/modules/identity/infrastructure/repositories/DrizzleEmailChangeRepository"
import { notifyByEmail, sendCodeByEmail } from "./notifyUserById"

/**
 * アドレスを変えるコードの HMAC を作る（#462 の design D2）。secret は BETTER_AUTH_SECRET。
 * ログインのコード（createOtpHasher）とは別の鍵にし、利用者と新しいアドレスも入れて、ほかの用途・人・アドレスでは合わなくする
 */
export function createEmailChangeCodeHasher(secret: string): (input: EmailChangeCodeInput) => string {
  const key = Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), "shopping-memos:email-change-code", 32))
  return ({ userId, newEmail, code }) =>
    createHmac("sha256", key).update(JSON.stringify([userId, newEmail, code])).digest("base64url")
}

/** 新しいアドレスにコードを送る。応答とは切り離し、失敗しても投げない */
export async function sendEmailChangeCode(newEmail: string, code: string): Promise<void> {
  await sendCodeByEmail(newEmail, "アドレスを変えるコード", { otp: code, type: "change-email" })
}

/** 変える前のアドレスに知らせる。失敗しても投げない（変更は戻さない） */
export async function notifyPreviousEmail(previousEmail: string, changedAt: Date): Promise<void> {
  await notifyByEmail(previousEmail, "アドレスの変更の通知", { kind: "email-changed", changedAt })
}
