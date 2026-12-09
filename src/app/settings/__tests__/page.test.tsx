import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { ReactNode } from "react"

/**
 * 設定画面のログアウト（#62 O9 の D6）。表示名の変更・すべての端末からのログアウトは AccountActions.test.tsx、
 * パスキーは PasskeySection.test.tsx で確かめる
 */
const onlineOnly = vi.hoisted(() => ({ disabled: false }))
vi.mock("@/hooks/useOnlineOnly", () => ({
  useOnlineOnly: () => ({ disabled: onlineOnly.disabled, hint: onlineOnly.disabled ? "オンラインのときに使えます" : null }),
}))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: { id: "u1", name: "ママ", email: "mama@example.com" },
    isLoading: false,
    login: vi.fn(),
    logout: vi.fn(),
  }),
}))
vi.mock("@/contexts/ThemeContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/ThemeContext")>()),
  useTheme: () => ({ theme: "default", setTheme: vi.fn(), isHydrated: true }),
}))
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: ({ title }: { title: string }) => <h1>{title}</h1> }))
vi.mock("@/components/features/settings/AccountActions", () => ({
  ACCOUNT_ONLINE_ONLY_HINT_ID: "account-online-only-hint",
  AccountActions: () => <p id="account-online-only-hint">hint</p>,
}))
vi.mock("@/components/features/settings/PasskeySection", () => ({ PasskeySection: () => null }))
vi.mock("@/components/pwa/InstallPrompt", () => ({ InstallPrompt: () => null }))

import SettingsPage from "../page"

// jsdom の <dialog> は showModal / close を持たないことがあるので、開閉だけを再現する（ConfirmDialog 用）
beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal?: () => void }
  proto.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute("open", "")
  }
  proto.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute("open")
  }
})

afterEach(() => {
  cleanup()
  onlineOnly.disabled = false
})

describe("設定画面のログアウト（#62 O9 の D6）", () => {
  it("オフラインではログアウトが押せず、アカウント欄の添え書きを指す", () => {
    onlineOnly.disabled = true
    render(<SettingsPage />)
    const logout = screen.getByTestId("logout-button")
    expect(logout).toBeDisabled()
    expect(logout).toHaveAttribute("aria-describedby", "account-online-only-hint")
  })

  it("ログアウトの確認を開いたあとにオフラインになると、確認を閉じる", () => {
    const { rerender } = render(<SettingsPage />)
    fireEvent.click(screen.getByTestId("logout-button"))
    expect(screen.getByText("ログアウトしますか？ログアウトすると、この端末はゲストの状態に戻ります。")).toBeInTheDocument()
    onlineOnly.disabled = true
    rerender(<SettingsPage />)
    expect(screen.queryByText("ログアウトしますか？ログアウトすると、この端末はゲストの状態に戻ります。")).toBeNull()
  })

  it("オンラインならログアウトが押せる", () => {
    render(<SettingsPage />)
    const logout = screen.getByTestId("logout-button")
    expect(logout).not.toBeDisabled()
    expect(logout).not.toHaveAttribute("aria-describedby")
  })
})
