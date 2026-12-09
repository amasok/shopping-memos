import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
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

  it("オンラインならログアウトが押せる", () => {
    render(<SettingsPage />)
    const logout = screen.getByTestId("logout-button")
    expect(logout).not.toBeDisabled()
    expect(logout).not.toHaveAttribute("aria-describedby")
  })
})
