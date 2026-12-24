import { E2EE_MESSAGES } from "@/components/features/e2ee/messages"
import { serverErrorCode } from "@/components/features/e2ee/useE2eeApi"
import { ACCOUNT_DELETION_ERRORS } from "@/shared/schemas/accountDeletion"

/** 退会の画面の文言（#360。design-ui.md の承認済みの文） */

/** 確認のために打たせる文字 */
export const DELETION_CONFIRMATION = "退会"

export const DELETION_MESSAGES = {
  choiceMissing: "どうするかを選んでいないグループがあります",
  successorGone: "選んだ人は、もうメンバーではありません。選び直してください",
  reauth: "安全のため、もう一度ログインしてください。ログインすると、この画面に戻ります。",
  cancelled: "退会を取り消しました",
  cancelFailed: "取り消せませんでした。もう一度お試しください",
  deletePlain:
    "メンバーが作ったリスト・商品・タグは、その人の個人のデータに残ります。あなたが作ったものは消えます。あなたが作ったリストは、ほかの人が足した商品も一緒に消えます。消える日は、グループの画面でメンバー全員に見えます。",
  deleteEncrypted:
    "鍵を受け取っているメンバーが作ったリスト・商品・タグは、その人の個人のデータに残ります。あなたや、鍵待ちの人・前に抜けた人が作ったものは消えます。消えるリストは、ほかの人が足した商品も一緒に消えます。消える日は、グループの画面でメンバー全員に見えます。",
} as const

export const deletionSummary = (executeAfter: Date) =>
  `申し込みから 7 日後の ${formatDeletionDate(executeAfter)} 以降に、アカウントとデータが消えます。それまでは今までどおり使え、いつでも取り消せます。消えた後は、運営にも戻せません。`

export const keyLossWarning = (groupName: string) =>
  `「${groupName}」の鍵を持っているのは、あなただけです。このまま消えると、残るメンバーはグループのデータを読めなくなることがあります。先に、メンバーにこのグループの画面を開いてもらうか、鍵を渡してください。残るメンバーにもメールで知らせます。`

/** 上の知らせ。期限を過ぎると、いつ実行されてもおかしくない */
export const bannerText = (executeAfter: Date, now: number) =>
  now < executeAfter.getTime()
    ? `${formatDeletionDate(executeAfter)} 以降にアカウントが消えます。心当たりがなければ取り消してください。`
    : "アカウントは、まもなく消えます。続けて使うなら、今すぐ取り消してください。"

export const groupNoticeText = (kind: "deletion" | "key-loss", executeAfter: Date) =>
  kind === "deletion"
    ? `オーナーが退会を申し込んだため、このグループは ${formatDeletionDate(executeAfter)} 以降に消えます。`
    : `鍵を持つ最後のメンバーが退会を申し込んでいます。${formatDeletionDate(executeAfter)} 以降に、このグループのデータを読めなくなることがあります。今、商品の名前が読めない人は、それまでに「鍵を渡してもらう」を押し、承認してもらってください。`

const jstDate = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", month: "long", day: "numeric" })

/** 日本時間の日付（例: 1月7日） */
export function formatDeletionDate(date: Date): string {
  return jstDate.format(date)
}

/** 申し込みを断られたときの文。どのグループのことかは、読み直した一覧のほうに出す */
export function requestErrorMessage(error: unknown): string {
  switch (serverErrorCode(error)) {
    case null:
      return E2EE_MESSAGES.network
    case "TOO_MANY_REQUESTS":
      return "リクエストが多すぎます。しばらくしてからお試しください"
    case ACCOUNT_DELETION_ERRORS.choiceMissing:
      return DELETION_MESSAGES.choiceMissing
    case ACCOUNT_DELETION_ERRORS.successorNotMember:
      return DELETION_MESSAGES.successorGone
    default:
      return "できませんでした。もう一度お試しください"
  }
}
