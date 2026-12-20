import { render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { LoginPromotionBanner } from "../LoginPromotionBanner"

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: null, isLoading: false }),
}))

describe("LoginPromotionBanner", () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it("未ログインのとき、メールアドレスやパスキーでのログインを勧める", () => {
    render(<LoginPromotionBanner />)

    expect(screen.getByText("メールアドレスやパスキーでログイン")).toBeInTheDocument()
    expect(screen.getByRole("link")).toHaveAttribute("href", "/login")
  })

  it("もう使えない Google でのログインを案内しない", () => {
    const { container } = render(<LoginPromotionBanner />)

    expect(container.textContent).not.toMatch(/Google/)
  })
})

describe("LoginPromotionBanner の位置（#295）", () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it("ログインの案内は追加のボタンの上で下のナビに重ならない", () => {
    render(<LoginPromotionBanner />)
    const banner = screen.getByRole("link").closest(".fixed")!
    expect(banner).toHaveClass("bottom-[calc(var(--bottom-nav-h)+5rem)]")
    expect(banner).not.toHaveClass("bottom-36")
  })
})
