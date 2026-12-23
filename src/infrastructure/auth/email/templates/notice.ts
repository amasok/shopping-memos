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

const jstFormat = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "long",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
})

/** 日本時間の日時（例: 2026年12月29日 10:05） */
function formatJst(date: Date): string {
  return jstFormat.format(date)
}

/** パスキーの追加・削除、暗号化の鍵の包みの変更、ロック、管理者のアラートの通知（設計書「パスキー経由の乗っ取り対策」「ロック時の通知と解除」） */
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
        `個人のデータを消して暗号化の鍵を作り直す申し込みがありました。${formatJst(notice.executeAfter)} 以降に実行できます。`,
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
