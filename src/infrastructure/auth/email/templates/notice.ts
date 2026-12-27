import { formatJstDateTime, formatJstMonthDay } from "@/lib/format"
import type { EmailNotice } from "../EmailSender"
import { buildContent, type EmailContent } from "./layout"

const PASSKEY_NAME_MAX = 64

/** 利用者が付けたパスキーの名前を本文に入れられる形にする（改行・制御文字を除き、長さを切る） */
function sanitizeName(name: string | undefined): string | undefined {
  if (!name) return undefined
  const flat = name.replace(/[\u0000-\u001f\u007f]+/g, " ").trim()
  return flat ? flat.slice(0, PASSKEY_NAME_MAX) : undefined
}

function passkeyLine(name: string | undefined): string[] {
  const safe = sanitizeName(name)
  return safe ? [`パスキーの名前: ${safe}`] : []
}

const LOGOUT_ADVICE =
  "心当たりがない場合は、メールのコードでログインし、設定画面の［すべての端末からログアウト］を押してから、身に覚えのないパスキーを削除してください。"

const E2EE_ADVICE =
  "心当たりがない場合は、設定画面の［すべての端末からログアウト］を押してから、復旧キーを作り直してください。"

/** パスキーの追加・削除、暗号化の鍵の包みの変更、退会、ロック、管理者のアラートの通知（設計書「パスキー経由の乗っ取り対策」「ロック時の通知と解除」） */
export function renderNoticeEmail(notice: EmailNotice): EmailContent {
  switch (notice.kind) {
    case "passkey-added":
      return buildContent("新しいパスキーが登録されました", [
        "あなたのアカウントに、新しいパスキーが登録されました。",
        ...passkeyLine(notice.passkeyName),
        LOGOUT_ADVICE,
      ])
    case "passkey-removed":
      return buildContent("パスキーが削除されました", [
        "あなたのアカウントから、パスキーが削除されました。",
        ...passkeyLine(notice.passkeyName),
        LOGOUT_ADVICE,
      ])
    case "e2ee-passkey-added":
      return buildContent("暗号化の鍵を開けるパスキーが追加されました", [
        "あなたのアカウントで、個人のデータの暗号化の鍵を、新しくパスキーで開けるようになりました。",
        E2EE_ADVICE,
        "身に覚えのないパスキーがあれば、設定画面で削除してください。削除したパスキーでは鍵を開けなくなります。",
      ])
    case "e2ee-passkey-removed":
      return buildContent("暗号化の鍵を開けるパスキーが減りました", [
        "あなたのアカウントで、個人のデータの暗号化の鍵を、パスキーの 1 つでは開けなくなりました。",
        E2EE_ADVICE,
      ])
    case "e2ee-recovery-replaced":
      return buildContent("復旧キーが作り直されました", [
        "あなたのアカウントの復旧キーが作り直されました。前の復旧キーは使えません。新しい復旧キーを保管してください。",
        E2EE_ADVICE,
      ])
    case "e2ee-keys-created":
      return buildContent("暗号化の鍵を準備しました", [
        "あなたのアカウントで、個人のデータの暗号化の鍵を準備しました。表示された復旧キーを保管してください。",
        "身に覚えがなければ、ほかの人があなたのアカウントにログインした可能性があります。設定画面の［すべての端末からログアウト］を押してください。",
      ])
    case "e2ee-reset-requested":
      return buildContent("個人のデータを消す申し込みがありました", [
        `個人のデータを消して暗号化の鍵を作り直す申し込みがありました。${formatJstDateTime(notice.executeAfter)} 以降に実行できます。`,
        "心当たりがなければ、鍵を開ける端末でアプリを開いて取り消してください。",
      ])
    case "e2ee-reset-cancelled":
      return buildContent("個人のデータを消す申し込みが取り消されました", [
        "個人のデータを消して暗号化の鍵を作り直す申し込みが取り消されました。個人のデータは消えません。",
        E2EE_ADVICE,
      ])
    case "e2ee-reset-executed":
      return buildContent("個人のデータを消しました", [
        "申し込みのとおり、個人のデータを消し、前の暗号化の鍵を使えなくしました。グループのデータとアカウントは残っています。",
        "続けて使うには、アプリを開いて新しい鍵を準備してください。",
      ])
    case "account-deletion-requested":
      return buildContent("退会の申し込みがありました", [
        `退会の申し込みがありました。${formatJstDateTime(notice.executeAfter)} 以降に、アカウントとデータが消えます。それまでは、アプリにログインして「取り消す」を押すと取り消せます。`,
        "心当たりがなければ、すぐに取り消し、設定画面の［すべての端末からログアウト］を押してください。",
      ])
    case "account-deletion-cancelled":
      return buildContent("退会の申し込みが取り消されました", [
        "退会の申し込みが取り消されました。アカウントとデータは消えません。",
        "心当たりがなければ、設定画面の［すべての端末からログアウト］を押してください。",
      ])
    case "account-deletion-postponed":
      return buildContent("退会の日を延ばしました", [
        `暗号化したグループの鍵を持つのがあなただけになったため、退会を ${formatJstDateTime(notice.executeAfter)} 以降に延ばしました。ほかのメンバーがデータを読めなくならないように、ほかのメンバーにアプリでグループの画面を開いてもらうか、鍵を渡してください。渡さなくても、この日を過ぎると退会します。`,
      ])
    case "account-deletion-executed":
      return buildContent("退会が完了しました", [
        "退会が完了し、アカウントとデータを消しました。",
        "お使いの端末に残ったデータは、その端末でアプリを開くと消えます。「ログインの有効期限が切れました」と出たら、「消す」を押してください。",
        "端末に残ったパスキーは使えません。端末の設定から消せます。",
      ])
    case "dormant-purge": {
      const date = formatJstMonthDay(notice.purgeAfter)
      return buildContent(`ログインしないと、個人のデータが${date}に消えます`, [
        `しばらくご利用がないため、暗号化されていない個人のリスト・商品・タグを、${date}以降に消します。消したデータは元に戻せません。`,
        "残したいときは、それまでにアプリを開いてログインし、画面の案内にそって暗号化を済ませてください。",
        "グループのデータとアカウントは消えません。",
      ])
    }
    case "email-changed":
      return buildContent("ログイン用のメールアドレスが変わりました", [
        `${formatJstDateTime(notice.changedAt)} に、ログイン用のメールアドレスが、このアドレスから別のアドレスに変わりました。`,
        "次からは新しいアドレスでログインしてください。このアドレスでログインすると、別の新しいアカウントになり、その端末のまだ送っていない変更は消えます。",
        "心当たりがなければ、このアドレスではログインせずに、パスキーでログインし、設定画面の［すべての端末からログアウト］を押して、メールアドレスを変え直してください。",
      ])
    case "mcp-token-created":
      return buildContent("外部のエージェントのトークンが発行されました", [
        "あなたのアカウントで、外部のエージェントが買い物メモを使うためのトークンが発行されました。このトークンを持つエージェントは、あなたの個人の商品を読めます。発行のときに許していれば、商品の追加と変更、買い物リストの作成、商品の削除もできます。",
        "心当たりがなければ、設定画面でそのトークンを取り消し、［すべての端末からログアウト］を押して、復旧キーを作り直してください。",
      ])
    case "group-key-loss":
      return buildContent("グループのデータを読めなくなることがあります", [
        `参加しているグループの 1 つで、鍵を持つ最後のメンバーが退会を申し込みました。${formatJstDateTime(notice.executeAfter)} 以降に、そのグループのデータを読めなくなることがあります。`,
        "それまでに、アプリでグループの画面を開いてください。商品の名前が読めないときは「鍵を渡してもらう」を押し、承認してもらってください。",
      ])
    case "group-invite":
      return buildContent("グループに招待されています", [
        `「${notice.inviterName}」さんから、買い物メモのグループに招待されています。`,
        `次のアドレスを開いて、このメールアドレスでログインし、グループの画面で参加を申し込んでください。招待は 7 日で無効になります。\n${notice.appUrl}`,
        "心当たりがなければ、このメールは無視してください。",
      ])
    case "otp-locked":
      return buildContent("ログインを一時的に制限しました", [
        "ログインの試行が繰り返されたため、一時的に制限しました。心当たりがなければ問題ありません。",
        "ご本人がパスキーでログインするか、ふだん使っている端末からメールのコードでログインすると、制限は解除されます。",
      ])
    case "otp-alert":
      return buildContent("ログインコードと通知のメールの送信数が多くなっています", [
        `直近 24 時間のログインコードと通知のメールの送信数が ${notice.sentCount} 通になり、しきい値の ${notice.threshold} 通を超えました。`,
        "送信サービスの 1 日の上限に近づいています。サーバーのログと送信サービスの管理画面を確認してください。",
      ])
  }
}
