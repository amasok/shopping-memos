import { E2EE_MESSAGES } from "@/components/features/e2ee/messages"
import { formatJstMonthDay } from "@/lib/format"
import { serverErrorCode } from "@/lib/trpcError"
import { ACCOUNT_DELETION_ERRORS } from "@/shared/schemas/accountDeletion"
import { EMAIL_CHANGE_ERRORS } from "@/shared/schemas/emailChange"

/** 退会の画面の文言（#360。design-ui.md の承認済みの文）。アドレスの変更の文言（#462）は下にある */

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

/** 日本時間の日付（例: 1月7日） */
export const formatDeletionDate = formatJstMonthDay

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

/** ログイン用のメールアドレスの変更の文言（#462 の design D8） */
export const EMAIL_CHANGE_MESSAGES = {
  about:
    "新しいアドレスに確認のコードを送ります。変えると、ほかの端末はログアウトします。ほかの端末に送っていない変更があれば、先に同期してください。グループのメンバーには、新しいアドレスが見えます。",
  /** 変える前にも、前のアドレスでログインしないよう伝える（proposal の「決めたこと」の 3） */
  oldAddress:
    "変えた後に前のアドレスでログインすると、別の新しいアカウントになり、その端末のまだ送っていない変更は消えます。",
  passkeyFirst: "先にパスキーを登録しておくと、今のアドレスを使えなくなっても変えられます。",
  notArrived: "届かないときは、アドレスと迷惑メールのフォルダを確かめてください",
  reauth: DELETION_MESSAGES.reauth,
  passkeyFailed: "パスキーで確かめられませんでした。もう一度送ると、やり直せます",
  invalidEmail: "メールアドレスの形式が正しくありません",
} as const

export const emailChangeSentText = (email: string) => `${email} に 6 桁のコードを送りました`

export const emailChangedText = (email: string) =>
  `メールアドレスを変えました。次からは ${email} でログインしてください。前のアドレスでログインすると、別の新しいアカウントになります。`

/**
 * アドレスの変更を断られた理由の符号。通信の失敗など、サーバーの答えでなければ null。
 * 送り直しの間隔と 1 日の上限は、どちらも TOO_MANY_REQUESTS なので、message で見分ける
 */
export function emailChangeErrorCode(error: unknown): string | null {
  const code = serverErrorCode(error)
  return code === "TOO_MANY_REQUESTS" && (error as Error).message === EMAIL_CHANGE_ERRORS.tooSoon
    ? EMAIL_CHANGE_ERRORS.tooSoon
    : code
}

/** アドレスの変更に失敗したときの文。action は、コードを送るか、コードを入れて変えるか */
export function emailChangeErrorMessage(error: unknown, action: "start" | "confirm"): string {
  switch (emailChangeErrorCode(error)) {
    case null:
      return action === "start"
        ? E2EE_MESSAGES.network
        : "変わったかを確かめられませんでした。通信の状態を確かめて、もう一度「変更する」を押してください"
    case "TOO_MANY_REQUESTS":
      return action === "start"
        ? "コードを送れる回数の上限に達しました。24 時間ほどおいてから、もう一度お試しください"
        : "リクエストが多すぎます。しばらくしてからお試しください"
    case EMAIL_CHANGE_ERRORS.same:
      return "今と同じアドレスです。新しいアドレスを入れてください"
    case EMAIL_CHANGE_ERRORS.tooSoon:
      return "前のコードを送ってから 1 分たっていません。少し待ってから、もう一度お試しください"
    case EMAIL_CHANGE_ERRORS.invalidCode:
      return "コードが正しくありません"
    case EMAIL_CHANGE_ERRORS.expired:
      return "このコードは使えません。5 分を過ぎたか、3 回まちがえました。コードを送り直してください"
    case EMAIL_CHANGE_ERRORS.inUse:
      return "このアドレスは、別のアカウントで使われています。別のアドレスを使うか、そのアカウントを退会してから、もう一度お試しください"
    default:
      return "できませんでした。もう一度お試しください"
  }
}
