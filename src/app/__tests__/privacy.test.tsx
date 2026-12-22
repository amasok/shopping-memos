import type { ReactNode } from "react"
import { describe, expect, it, vi } from "vitest"
import { render, screen } from "@testing-library/react"

/** プライバシーの説明（#299 の 2.5） */
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))

import PrivacyPolicyPage from "../privacy/page"

describe("プライバシーの説明", () => {
  it("守るもの・守らないもの・なくしたとき・URL のプレビューが書いてあり、まだ暗号化していないとわかる", () => {
    const { container } = render(<PrivacyPolicyPage />)
    const section = screen.getByTestId("privacy-encryption")
    expect(section).toHaveTextContent("いまは鍵の準備だけができます")
    expect(section).toHaveTextContent("暗号化が始まると守られるもの")
    expect(section).toHaveTextContent("グループのデータ")
    expect(section).toHaveTextContent("パスキーと復旧キーを両方なくすと、個人のデータは運営にも戻せません")
    expect(container).toHaveTextContent("設定画面の「URL のプレビューを表示する」を切ると、URL を送りません")
    expect(container).not.toHaveTextContent(/PRF|E2EE/)
  })
})
