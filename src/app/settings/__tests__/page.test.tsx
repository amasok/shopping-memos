import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { ReactNode } from "react"

/**
 * 設定画面のログアウト（#62 O9 の D6）。表示名の変更・すべての端末からのログアウトは AccountActions.test.tsx、
 * パスキーは PasskeySection.test.tsx で確かめる
 */
const onlineOnly = vi.hoisted(() => ({ disabled: false }))
vi.mock("@/hooks/useOnlineOnly", () => ({
  useOnlineOnly: () => ({ disabled: onlineOnly.disabled, hint: onlineOnly.disabled ? "オンラインのときに使えます" : null }),
}))
const account = vi.hoisted(() => ({ extra: {} as Record<string, string> }))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: { id: "u1", name: "ママ", email: "mama@example.com", ...account.extra },
    isLoading: false,
    login: vi.fn(),
    logout: vi.fn(),
  }),
}))
// ログアウトの前の未送信の数え（#62 O9 の D4）。未送信があるときは LogoutConfirmDialog.test.tsx で確かめる
const queue = vi.hoisted(() => ({ count: 0, wait: null as Promise<number> | null }))
vi.mock("@/lib/auth/deviceCleanup", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/deviceCleanup")>()),
  countQueue: async () => queue.wait ?? queue.count,
}))
vi.mock("@/contexts/SyncContext", () => ({
  useSync: () => ({ engine: null, sync: async () => {}, requestCounts: new Map([["g1", 2]]) }),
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
vi.mock("@/components/features/settings/EncryptionSection", () => ({ EncryptionSection: () => null }))
vi.mock("@/components/features/settings/McpTokenSection", () => ({
  McpTokenSection: () => null,
  McpProtectionNote: () => null,
}))
vi.mock("@/components/pwa/InstallPrompt", () => ({ InstallPrompt: () => null }))
const push = vi.hoisted(() => vi.fn())
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))

import { UserDbTimeoutError } from "@/lib/auth/deviceCleanup"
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

describe("設定画面のアカウント欄（#306）", () => {
  it("以前の画像がある利用者にも共通のアイコンが出て、画像を読みにいかない", () => {
    const url = "https://lh3.googleusercontent.com/a"
    account.extra = { avatarUrl: url, image: url }
    const { container } = render(<SettingsPage />)
    account.extra = {}
    expect(screen.getByTestId("account-icon").querySelector("svg")).not.toBeNull()
    expect(container.querySelector("img")).toBeNull()
    expect(container.innerHTML).not.toContain("googleusercontent")
  })
})

it("タグとグループを一番上に、テーマをその下に、アカウントの操作を下に置く", () => {
  render(<SettingsPage />)
  const order = ["settings-tags-link", "settings-groups-link", "theme-orange", "account-name", "logout-button", "settings-privacy-link"]
  const page = screen.getByTestId("settings-page")
  const shown = [...page.querySelectorAll("[data-testid]")].map((element) => element.getAttribute("data-testid"))
  expect(shown.filter((id) => id !== null && order.includes(id))).toEqual(order)
})

it("グループ管理のリンクに、承認待ちの件数を出す（#300）", () => {
  render(<SettingsPage />)
  expect(screen.getByTestId("settings-groups-link")).toHaveTextContent("承認待ち 2 件")
})

it("「退会する」で退会の画面に移り、オフラインでは押せない（#360）", () => {
  const { rerender } = render(<SettingsPage />)
  const button = screen.getByRole("button", { name: "退会する" })
  fireEvent.click(button)
  expect(push).toHaveBeenCalledWith("/settings/delete-account")
  onlineOnly.disabled = true
  rerender(<SettingsPage />)
  expect(button).toBeDisabled()
  expect(button).toHaveAttribute("aria-describedby", "account-online-only-hint")
})

describe("設定画面のログアウト（#62 O9 の D6）", () => {
  it("オフラインではログアウトが押せず、アカウント欄の添え書きを指す", () => {
    onlineOnly.disabled = true
    render(<SettingsPage />)
    const logout = screen.getByTestId("logout-button")
    expect(logout).toBeDisabled()
    expect(logout).toHaveAttribute("aria-describedby", "account-online-only-hint")
  })

  it("ログアウトの確認を開いたあとにオフラインになると、確認を閉じる", async () => {
    const { rerender } = render(<SettingsPage />)
    await act(async () => {
      fireEvent.click(screen.getByTestId("logout-button"))
    })
    expect(screen.getByText("ログアウトしますか？ログアウトすると、この端末はゲストの状態に戻ります。")).toBeInTheDocument()
    onlineOnly.disabled = true
    rerender(<SettingsPage />)
    expect(screen.queryByText("ログアウトしますか？ログアウトすると、この端末はゲストの状態に戻ります。")).toBeNull()
  })

  it("件数を数えている間はログアウトを押せず、数えられなければボタンの下に閉じて開き直す案内を出す（#354）", async () => {
    let fail: (error: Error) => void = () => {}
    queue.wait = new Promise<number>((_, reject) => (fail = reject))
    render(<SettingsPage />)
    await act(async () => {
      fireEvent.click(screen.getByTestId("logout-button"))
    })
    expect(screen.getByTestId("logout-button")).toBeDisabled()
    await act(async () => fail(new UserDbTimeoutError()))
    queue.wait = null
    expect(screen.getByTestId("logout-button")).toBeEnabled()
    expect(screen.getByTestId("logout-error").textContent).toBe(
      "ログアウトできませんでした。ほかのタブとホーム画面のアプリを全部閉じて、開き直してください"
    )
  })

  it("オンラインならログアウトが押せる", () => {
    render(<SettingsPage />)
    const logout = screen.getByTestId("logout-button")
    expect(logout).not.toBeDisabled()
    expect(logout).not.toHaveAttribute("aria-describedby")
  })
})

describe("アプリ情報の版", () => {
  afterEach(() => vi.unstubAllEnvs())

  it("ビルドのときに入れたリリースのタグを出す", () => {
    vi.stubEnv("NEXT_PUBLIC_RELEASE_TAG", "v9.8.7")
    render(<SettingsPage />)
    expect(screen.getByText("買い物メモ v9.8.7")).toBeInTheDocument()
  })
})
