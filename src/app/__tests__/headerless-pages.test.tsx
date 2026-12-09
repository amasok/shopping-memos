import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import type { ReactNode } from "react"

/**
 * ヘッダーのない画面の上の safe-area と dvh、選べる本文（#295）
 */
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams() }))
vi.mock("@/components/auth/LoginForm", () => ({ LoginForm: () => <form aria-label="ログイン" /> }))
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: ({ title }: { title: string }) => <h1>{title}</h1> }))

import LoginPage from "../login/page"
import OfflinePage from "../~offline/page"
import TermsOfServicePage from "../terms/page"
import PrivacyPolicyPage from "../privacy/page"

afterEach(cleanup)

function outerOf(ui: React.ReactElement) {
  const { container } = render(ui)
  return container.firstElementChild!
}

describe("ヘッダーのない画面（#295）", () => {
  it.each([
    ["ログイン", () => <LoginPage />],
    ["オフライン", () => <OfflinePage />],
  ])("%s の画面の高さは dvh で決める", (_name, ui) => {
    const outer = outerOf(ui())
    expect(outer).toHaveClass("min-h-dvh")
    expect(outer).not.toHaveClass("min-h-screen")
  })

  it.each([
    ["ログイン", () => <LoginPage />],
    ["オフライン", () => <OfflinePage />],
  ])("%s の画面は上の safe-area の分だけ余白を持つ", (_name, ui) => {
    const outer = outerOf(ui())
    expect(outer.className).toMatch(/pt-\[[^\]]*env\(safe-area-inset-top\)[^\]]*\]/)
  })
})

describe("選べる本文（#295）", () => {
  it("利用規約とプライバシーポリシーの本文は選べる", () => {
    render(<TermsOfServicePage />)
    expect(screen.getByText(/本利用規約/).closest(".selectable")).not.toBeNull()
    cleanup()
    render(<PrivacyPolicyPage />)
    const body = document.querySelector(".prose")
    expect(body).not.toBeNull()
    expect(body).toHaveClass("selectable")
  })
})
