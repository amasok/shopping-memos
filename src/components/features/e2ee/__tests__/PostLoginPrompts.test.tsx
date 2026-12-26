import type { ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"

/** ログインの後の案内のうち、期限で消すことの知らせ（#299 の段階 6） */
const state = vi.hoisted(() => ({ user: { id: "u1" } as { id: string } | null, gateIsClear: true }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: state.user }) }))
vi.mock("@/components/auth/PasskeyPrompt", () => ({ PasskeyPrompt: () => null }))
vi.mock("../EncryptionGate", () => ({
  EncryptionGate: ({ children }: { children: ReactNode }) => (state.gateIsClear ? children : null),
}))

import { PostLoginPrompts } from "../PostLoginPrompts"

const notice = () => screen.queryByTestId("dormant-policy-notice")

beforeEach(() => {
  localStorage.clear()
  state.user = { id: "u1" }
  state.gateIsClear = true
})

describe("期限で消すことの案内", () => {
  // Scenario: ログインした利用者に期限を 1 回だけ知らせる
  it("日数・メールの知らせ・消えないものを出し、閉じたら同じ人にはもう出さない", async () => {
    const view = render(<PostLoginPrompts dormantDays={180} />)
    expect(notice()).toHaveTextContent("アプリを使わないまま 180 日たつと、暗号化されていない個人のリスト・商品・タグを消します")
    expect(notice()).toHaveTextContent("30 日前と 7 日前に、メールでお知らせします")
    expect(notice()).toHaveTextContent("グループのデータとアカウントは消えません")
    fireEvent.click(screen.getByTestId("dormant-policy-close"))
    await waitFor(() => expect(notice()).toBeNull())
    view.unmount()

    const again = render(<PostLoginPrompts dormantDays={180} />)
    expect(notice()).toBeNull()
    state.user = { id: "u2" }
    again.rerender(<PostLoginPrompts dormantDays={180} />)
    expect(notice()).toBeInTheDocument()
  })

  it("期限が決まっていないとき・ログインしていないとき・鍵の画面が出ているときは出さない", () => {
    const view = render(<PostLoginPrompts />)
    expect(notice()).toBeNull()
    state.gateIsClear = false
    view.rerender(<PostLoginPrompts dormantDays={180} />)
    expect(notice()).toBeNull()
    state.gateIsClear = true
    state.user = null
    view.rerender(<PostLoginPrompts dormantDays={180} />)
    expect(notice()).toBeNull()
  })
})
