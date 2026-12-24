import type { ReactNode } from "react"
import { describe, expect, it, vi } from "vitest"
import { render, screen } from "@testing-library/react"

/** プライバシーの説明（#299 の 2.5） */
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))

import PrivacyPolicyPage from "../privacy/page"

describe("プライバシーの説明", () => {
  it("守るもの・守らないもの・なくしたとき・URL のプレビューが書いてあり、鍵の準備の後に暗号化するとわかる", () => {
    const { container } = render(<PrivacyPolicyPage />)
    const section = screen.getByTestId("privacy-encryption")
    expect(section).toHaveTextContent("鍵を準備すると、個人のデータを、お使いの端末だけが開ける鍵で暗号化します")
    expect(section).toHaveTextContent("守られるもの")
    expect(section).toHaveTextContent("グループのデータ")
    expect(section).toHaveTextContent("パスキーと復旧キーを両方なくすと、個人のデータは運営にも戻せません")
    expect(container).toHaveTextContent("設定画面の「URL のプレビューを表示する」を切ると、URL を送りません")
    expect(container).not.toHaveTextContent(/PRF|E2EE/)
  })

  it("グループのデータの暗号化と、招待先のアドレスの扱い（目的・暗号化・7 日の期限・送った記録）が書いてある（#300）", () => {
    const { container } = render(<PrivacyPolicyPage />)
    const section = screen.getByTestId("privacy-encryption")
    // スイッチを入れるまでは、準備がそろっても始まらない
    expect(section).toHaveTextContent("グループのデータの暗号化は、メンバー全員の準備がそろったグループから、順に始めます")
    expect(section).toHaveTextContent("始まると、メンバーだけが持つグループの鍵で暗号化します")
    expect(section).toHaveTextContent("まだ暗号化していないグループのデータ")
    expect(section).toHaveTextContent("鍵を持つメンバーがだれもいなくなると、運営にも戻せません")
    expect(container).toHaveTextContent("招待先のメールアドレスは、暗号化して保存し")
    expect(container).toHaveTextContent("招待は 7 日で期限が切れ、期限を過ぎたものは順に削除します")
    expect(container).toHaveTextContent("送った記録を 30 日残しますが")
  })

  it("ログインのときに記録する情報・目的・残す期間・暗号化して保存することが書いてある（#306）", () => {
    const { container } = render(<PrivacyPolicyPage />)
    expect(container).toHaveTextContent(
      "ログインの記録：ログインしたときの日時、ログインの方法、IP アドレス、ブラウザの情報（種類やバージョンなど）"
    )
    expect(container).toHaveTextContent("不正ログインの防止と調査")
    expect(container).toHaveTextContent("IP アドレスとブラウザの情報は、暗号化して保存します")
    expect(container).toHaveTextContent("ログインの履歴は 90 日")
    expect(container).toHaveTextContent("ログインコードの送信と入力・パスキーの登録の記録は 30 日")
    expect(container).toHaveTextContent("ログアウトするか期限が切れるまで残し")
  })

  it("持たなくなったプロフィール画像は、収集する情報に出ない（#306）", () => {
    const { container } = render(<PrivacyPolicyPage />)
    expect(container).toHaveTextContent("以前 Google でログインしていた場合は、 そのときに取得した名前・メールアドレス）")
    expect(container).not.toHaveTextContent("プロフィール画像")
  })
})
