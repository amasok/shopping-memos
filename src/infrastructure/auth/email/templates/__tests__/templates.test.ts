// @vitest-environment node
import { describe, it, expect } from "vitest"
import { escapeHtml } from "../escape"
import { OTP_EXPIRES_MINUTES, renderOtpEmail } from "../otp"
import { renderNoticeEmail } from "../notice"
import type { EmailNotice } from "../../EmailSender"

const URL_PATTERN = /https?:\/\/|www\./i

describe("HTML のエスケープ", () => {
  it("& < > \" ' をエスケープする", () => {
    expect(escapeHtml(`<a href="x">&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;")
  })
})

describe("OTP のメール", () => {
  it("件名と本文が日本語で、コードと有効期限を含む", () => {
    const mail = renderOtpEmail({ otp: "123456", type: "sign-in" })
    expect(mail.subject).toBe("【買い物メモ】ログインコード")
    expect(mail.text).toContain("123456")
    expect(mail.text).toContain(`${OTP_EXPIRES_MINUTES} 分`)
    expect(mail.text).toContain("心当たりがない場合")
    expect(mail.html).toContain("123456")
    expect(mail.html).toContain(`${OTP_EXPIRES_MINUTES} 分`)
  })

  it("件名にコードを入れない（通知のプレビューや転送で漏れにくくする）", () => {
    expect(renderOtpEmail({ otp: "123456", type: "sign-in" }).subject).not.toContain("123456")
  })

  it("アドレスを変えるコードは、変更の画面に入れるコードだと書き、頼んでいない人に教えないよう案内する（#462）", () => {
    const mail = renderOtpEmail({ otp: "123456", type: "change-email" })
    expect(mail.subject).toBe("【買い物メモ】確認コード")
    expect(mail.text).toContain("「メールアドレスを変更」の画面")
    expect(mail.text).toContain("123456")
    expect(mail.text).toContain(`${OTP_EXPIRES_MINUTES} 分`)
    expect(mail.text).toContain("あなたが頼んだものでなければ、コードをだれにも教えないでください")
    expect(mail.text).not.toContain("ログイン画面")
  })

  it.each(["sign-in", "email-verification", "forget-password", "change-email"] as const)(
    "type が %s でも URL を含まない",
    (type) => {
      const mail = renderOtpEmail({ otp: "000000", type })
      expect(mail.text).not.toMatch(URL_PATTERN)
      expect(mail.html).not.toMatch(URL_PATTERN)
      expect(mail.html).not.toMatch(/<a\s/i)
    }
  )

  it("確認用の type では件名を確認コードにする", () => {
    expect(renderOtpEmail({ otp: "123456", type: "email-verification" }).subject).toBe(
      "【買い物メモ】確認コード"
    )
  })

  it.each(["12345", "1234567", "12345a", "<b>1</b>", "", "１２３４５６"])(
    "6 桁の半角数字でないコード（%s）は拒否する",
    (otp) => {
      expect(() => renderOtpEmail({ otp, type: "sign-in" })).toThrow()
    }
  )
})

describe("通知のメール", () => {
  const notices: EmailNotice[] = [
    { kind: "passkey-added" },
    { kind: "passkey-removed" },
    { kind: "e2ee-passkey-added" },
    { kind: "e2ee-passkey-removed" },
    { kind: "e2ee-recovery-replaced" },
    { kind: "e2ee-keys-created" },
    { kind: "e2ee-reset-requested", executeAfter: new Date("2026-12-28T15:30:00Z") },
    { kind: "e2ee-reset-cancelled" },
    { kind: "e2ee-reset-executed" },
    { kind: "otp-locked" },
    { kind: "otp-alert", sentCount: 71, threshold: 70 },
    { kind: "account-deletion-requested", executeAfter: new Date("2026-12-28T15:30:00Z") },
    { kind: "account-deletion-cancelled" },
    { kind: "account-deletion-postponed", executeAfter: new Date("2026-12-28T15:30:00Z") },
    { kind: "account-deletion-executed" },
    { kind: "group-key-loss", executeAfter: new Date("2026-12-28T15:30:00Z") },
    { kind: "mcp-token-created" },
    { kind: "email-changed", changedAt: new Date("2026-12-28T15:30:00Z") },
    { kind: "dormant-purge", purgeAfter: new Date("2026-12-28T15:30:00Z") },
  ]

  it("期限で消す前の知らせは、決まった件名と本文に、消す日を日本時間で入れる（#299 の段階 6）", () => {
    const mail = renderNoticeEmail({ kind: "dormant-purge", purgeAfter: new Date("2026-12-28T15:30:00Z") })
    expect(mail.subject).toBe("【買い物メモ】ログインしないと、個人のデータが12月29日に消えます")
    expect(mail.text.replace(/\n/g, "")).toContain(
      "しばらくご利用がないため、暗号化されていない個人のリスト・商品・タグを、12月29日以降に消します。消したデータは元に戻せません。残したいときは、それまでにアプリを開いてログインし、画面の案内にそって暗号化を済ませてください。グループのデータとアカウントは消えません。"
    )
  })

  it("アドレスが変わった知らせは、日時と、前のアドレスでログインするとどうなるかと、心当たりがないときの対処を書く（#462）", () => {
    const mail = renderNoticeEmail({ kind: "email-changed", changedAt: new Date("2026-12-28T15:30:00Z") })
    expect(mail.subject).toBe("【買い物メモ】ログイン用のメールアドレスが変わりました")
    expect(mail.text).toMatch(/2026年12月29日 0?0:30 に/)
    expect(mail.text).toContain(
      "このアドレスでログインすると、別の新しいアカウントになり、その端末のまだ送っていない変更は消えます"
    )
    expect(mail.text).toContain(
      "心当たりがなければ、このアドレスではログインせずに、パスキーでログインし、設定画面の［すべての端末からログアウト］を押して、メールアドレスを変え直してください"
    )
  })

  it("外部のエージェントのトークンの発行の通知は、できることと止め方を案内する（#304）", () => {
    const { text } = renderNoticeEmail({ kind: "mcp-token-created" })
    expect(text).toContain("あなたの個人の商品を読めます")
    expect(text).toContain("発行のときに許していれば、商品の追加と変更、買い物リストの作成、商品の削除もできます")
    expect(text).toContain("設定画面でそのトークンを取り消し、［すべての端末からログアウト］を押して、復旧キーを作り直してください")
  })

  it.each(["account-deletion-requested", "account-deletion-postponed", "group-key-loss"] as const)(
    "%s の通知は、消える日時を日本時間で書く（#360）",
    (kind) => {
      const { text } = renderNoticeEmail({ kind, executeAfter: new Date("2026-12-28T15:30:00Z") })
      expect(text).toMatch(/2026年12月29日 0?0:30 以降に/)
    }
  )

  it("退会の申し込みと取り消しの通知は、心当たりがないときの止め方を案内する（#360）", () => {
    const requested = renderNoticeEmail({ kind: "account-deletion-requested", executeAfter: new Date() }).text
    expect(requested).toContain("アプリにログインして「取り消す」を押すと取り消せます")
    for (const text of [requested, renderNoticeEmail({ kind: "account-deletion-cancelled" }).text]) {
      expect(text).toContain("心当たりがなければ")
      expect(text).toContain("すべての端末からログアウト")
    }
  })

  it("退会の完了の通知は、端末に残ったデータとパスキーの消し方を案内する（#360）", () => {
    const { text } = renderNoticeEmail({ kind: "account-deletion-executed" })
    expect(text).toContain("「ログインの有効期限が切れました」と出たら、「消す」を押してください")
    expect(text).toContain("端末に残ったパスキーは使えません")
  })

  it("グループを読めなくなる通知は、防ぎ方を案内する（#360）", () => {
    const { text } = renderNoticeEmail({ kind: "group-key-loss", executeAfter: new Date() })
    expect(text).toContain("アプリでグループの画面を開いてください")
    expect(text).toContain("「鍵を渡してもらう」を押し、承認してもらってください")
  })

  it.each(notices)("$kind の通知は件名と本文があり、URL を含まない", (notice) => {
    const mail = renderNoticeEmail(notice)
    expect(mail.subject).toMatch(/^【買い物メモ】/)
    expect(mail.text.length).toBeGreaterThan(0)
    expect(mail.text).not.toMatch(URL_PATTERN)
    expect(mail.html).not.toMatch(URL_PATTERN)
  })

  it("暗号化の鍵のパスキーの追加の通知は、身に覚えのないパスキーの削除も案内する（#299）", () => {
    expect(renderNoticeEmail({ kind: "e2ee-passkey-added" }).text).toContain("身に覚えのないパスキー")
  })

  it("鍵の準備の通知は、本人がした準備でも届くので、身に覚えがないときの案内を添える（#299）", () => {
    const { text } = renderNoticeEmail({ kind: "e2ee-keys-created" })
    expect(text).toContain("暗号化の鍵を準備しました")
    expect(text).toContain("身に覚えがなければ")
  })

  it("作り直しの申し込みの通知は、実行できる日時を日本時間で書き、取り消し方を案内する（#299）", () => {
    const { text } = renderNoticeEmail({ kind: "e2ee-reset-requested", executeAfter: new Date("2026-12-28T15:30:00Z") })
    expect(text).toMatch(/2026年12月29日 0?0:30 以降に実行できます/)
    expect(text).toContain("鍵を開ける端末でアプリを開いて取り消してください")
  })

  it("パスキーの追加の通知は、心当たりがなければすべての端末からログアウトするよう案内する", () => {
    const mail = renderNoticeEmail({ kind: "passkey-added", passkeyName: "iPhone" })
    expect(mail.subject).toBe("【買い物メモ】新しいパスキーが登録されました")
    expect(mail.text).toContain("iPhone")
    expect(mail.text).toContain("すべての端末からログアウト")
  })

  it("パスキーの削除の通知は、名前があれば本文に入れる", () => {
    const mail = renderNoticeEmail({ kind: "passkey-removed", passkeyName: "Pixel" })
    expect(mail.subject).toBe("【買い物メモ】パスキーが削除されました")
    expect(mail.text).toContain("Pixel")
  })

  it("パスキーの名前は HTML でエスケープし、件名には入れない", () => {
    const name = `<img src=x onerror="alert(1)">`
    const mail = renderNoticeEmail({ kind: "passkey-added", passkeyName: name })
    expect(mail.html).not.toContain("<img")
    expect(mail.html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;")
    expect(mail.subject).not.toContain("img")
  })

  it("パスキーの名前の改行は空白にし、長すぎる名前は切り詰める", () => {
    const mail = renderNoticeEmail({ kind: "passkey-added", passkeyName: `a\r\nb${"x".repeat(200)}` })
    expect(mail.text).toContain("a b")
    expect(mail.text).not.toContain("x".repeat(65))
  })

  it("ロックの通知は、心当たりがなければ問題ないと伝える", () => {
    const mail = renderNoticeEmail({ kind: "otp-locked" })
    // specs（61-a3b「制限の通知と解除」）の文言
    expect(mail.text).toContain("ログインの試行が繰り返されたため、一時的に制限しました。心当たりがなければ問題ありません")
    expect(mail.text).toContain("心当たりがなければ問題ありません")
  })

  it("管理者のアラートは、ログインコードと通知のメールの送信数だと書く（#250）", () => {
    const mail = renderNoticeEmail({ kind: "otp-alert", sentCount: 71, threshold: 70 })
    expect(mail.subject).toContain("ログインコードと通知のメールの送信数")
    expect(mail.text).toContain("ログインコードと通知のメールの送信数が 71 通")
  })

  it("グループの招待は、招待した人の表示名とアプリの URL だけを入れ、グループの名前は入れない（#300）", () => {
    const mail = renderNoticeEmail({ kind: "group-invite", inviterName: `<b>太郎</b>`, appUrl: "https://app.example" })
    expect(mail.subject).toBe("【買い物メモ】グループに招待されています")
    expect(mail.text).toContain("「<b>太郎</b>」さんから")
    expect(mail.text.match(/https?:\/\/\S+/g)).toEqual(["https://app.example"])
    expect(mail.html).not.toContain("<b>太郎")
    expect(mail.html).toContain("&lt;b&gt;太郎")
  })

  it("管理者のアラートは送信数としきい値を含む", () => {
    const mail = renderNoticeEmail({ kind: "otp-alert", sentCount: 71, threshold: 70 })
    expect(mail.text).toContain("71")
    expect(mail.text).toContain("70")
  })
})
