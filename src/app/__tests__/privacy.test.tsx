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
