import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest"
import { render, screen, act, fireEvent } from "@testing-library/react"

/**
 * 設定画面のアカウント欄の操作（#61 A4）
 */
const state = vi.hoisted(() => ({
  auth: {
    user: { id: "u1", name: "ママ", email: "mama@example.com" } as { id: string; name: string; email: string },
    refresh: vi.fn(async () => {}),
    logoutAllDevices: vi.fn(async () => {}),
  },
  mutateAsync: vi.fn(async (input: { name: string }) => ({ name: input.name })),
}))

// オフラインのときの無効化（#62 O9 の D6）。判定は useConnectivity.test.ts で確かめる
const onlineOnly = vi.hoisted(() => ({ disabled: false }))
vi.mock("@/hooks/useOnlineOnly", () => ({
  useOnlineOnly: () => ({ disabled: onlineOnly.disabled, hint: onlineOnly.disabled ? "オンラインのときに使えます" : null }),
}))
const push = vi.hoisted(() => vi.fn())
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => state.auth }))
// ログアウトの前の未送信の数え（#62 O9 の D4）。未送信があるときは LogoutConfirmDialog.test.tsx で確かめる
const queue = vi.hoisted(() => ({ count: 0, wait: null as Promise<number> | null }))
vi.mock("@/lib/auth/deviceCleanup", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/deviceCleanup")>()),
  countQueue: async () => queue.wait ?? queue.count,
}))
vi.mock("@/contexts/SyncContext", () => ({ useSync: () => ({ engine: null, sync: async () => {} }) }))
vi.mock("@/infrastructure/trpc/client", () => ({
  trpc: { identity: { updateProfile: { useMutation: () => ({ mutateAsync: state.mutateAsync, isPending: false }) } } },
}))

import { UserDbTimeoutError } from "@/lib/auth/deviceCleanup"
import { AccountActions } from "../AccountActions"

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

beforeEach(() => {
  state.auth.refresh.mockReset().mockResolvedValue(undefined)
  state.auth.logoutAllDevices.mockReset().mockResolvedValue(undefined)
  state.mutateAsync.mockReset().mockImplementation(async (input) => ({ name: input.name }))
})

describe("設定画面のアカウント欄", () => {
  it("設定画面で表示名を変えられる（今の表示名から始め、保存したらシートを閉じる）", async () => {
    render(<AccountActions />)
    fireEvent.click(screen.getByTestId("change-display-name-button"))
    const input = screen.getByTestId("display-name-input")
    expect(input).toHaveValue("ママ")
    fireEvent.change(input, { target: { value: "おかあさん" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("display-name-submit"))
    })
    expect(state.mutateAsync).toHaveBeenCalledWith({ name: "おかあさん" })
    expect(state.auth.refresh).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId("display-name-input")).toBeNull()
  })

  it("表示名の変更でも、初回と同じ検証をする", async () => {
    render(<AccountActions />)
    fireEvent.click(screen.getByTestId("change-display-name-button"))
    fireEvent.change(screen.getByTestId("display-name-input"), { target: { value: "たろ‮う" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("display-name-submit"))
    })
    expect(state.mutateAsync).not.toHaveBeenCalled()
    expect(screen.getByTestId("display-name-error")).toHaveTextContent("使えない文字が含まれています")
  })

  // Scenario: 設定画面に表示名とメールアドレスが出る（値は設定画面の page.test.tsx）
  it("「メールアドレスを変更」で、変更の画面に移る（#462）", () => {
    render(<AccountActions />)
    fireEvent.click(screen.getByRole("button", { name: "メールアドレスを変更" }))
    expect(push).toHaveBeenCalledWith("/settings/change-email")
  })

  it("すべての端末からログアウトの前に確認する", async () => {
    render(<AccountActions />)
    await act(async () => {
      fireEvent.click(screen.getByTestId("logout-all-devices-button"))
    })
    expect(
      screen.getByText("すべての端末からログアウトしますか？この端末も含めて、もう一度メールのコードでログインが必要になります")
    ).toBeInTheDocument()
    expect(state.auth.logoutAllDevices).not.toHaveBeenCalled()

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "ログアウトする" }))
    })
    expect(state.auth.logoutAllDevices).toHaveBeenCalledTimes(1)
  })

  it("すべての端末からログアウトに失敗したら、知らせる", async () => {
    state.auth.logoutAllDevices.mockRejectedValue(new Error("revoke failed"))
    render(<AccountActions />)
    expect(screen.queryByTestId("logout-all-devices-error")).toBeNull()
    await act(async () => {
      fireEvent.click(screen.getByTestId("logout-all-devices-button"))
    })
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "ログアウトする" }))
    })
    expect(screen.getByTestId("logout-all-devices-error")).toHaveTextContent(
      "ログアウトできませんでした。通信を確かめてもう一度お試しください"
    )
  })

  it("件数を数えている間はボタンを押せず、数えられなければ閉じて開き直す案内を出す（#354）", async () => {
    let fail: (error: Error) => void = () => {}
    queue.wait = new Promise<number>((_, reject) => (fail = reject))
    render(<AccountActions />)
    await act(async () => {
      fireEvent.click(screen.getByTestId("logout-all-devices-button"))
    })
    expect(screen.getByTestId("logout-all-devices-button")).toBeDisabled()
    await act(async () => fail(new UserDbTimeoutError()))
    queue.wait = null
    expect(screen.getByTestId("logout-all-devices-button")).toBeEnabled()
    expect(screen.getByTestId("logout-all-devices-error").textContent).toBe(
      "ログアウトできませんでした。ほかのタブとホーム画面のアプリを全部閉じて、開き直してください"
    )
    expect(state.auth.logoutAllDevices).not.toHaveBeenCalled()
  })

  it("確認でキャンセルすると、すべての端末からログアウトしない", async () => {
    render(<AccountActions />)
    await act(async () => {
      fireEvent.click(screen.getByTestId("logout-all-devices-button"))
    })
    fireEvent.click(screen.getByRole("button", { name: "キャンセル" }))
    expect(state.auth.logoutAllDevices).not.toHaveBeenCalled()
  })
})

describe("オフラインのときのアカウントの操作（#62 O9 の D6）", () => {
  afterEach(() => {
    onlineOnly.disabled = false
  })

  // Scenario: オフラインではアドレスの変更を押せない（#462）
  it("オフラインでは表示名とアドレスの変更・すべての端末からのログアウトが押せず、オンラインのときに使えますが出る", () => {
    onlineOnly.disabled = true
    render(<AccountActions />)
    const hint = screen.getByTestId("online-only-hint")
    expect(hint).toHaveTextContent("オンラインのときに使えます")
    for (const id of ["change-display-name-button", "change-email-button", "logout-all-devices-button"]) {
      expect(screen.getByTestId(id)).toBeDisabled()
      expect(screen.getByTestId(id)).toHaveAttribute("aria-describedby", hint.id)
    }
  })

  it("オンラインなら押せて、添え書きは出ない", () => {
    render(<AccountActions />)
    expect(screen.getByTestId("change-display-name-button")).not.toBeDisabled()
    expect(screen.getByTestId("logout-all-devices-button")).not.toBeDisabled()
    expect(screen.queryByTestId("online-only-hint")).toBeNull()
  })
})

describe("開いたあとにオフラインになったとき（#62 O9 の D6）", () => {
  afterEach(() => {
    onlineOnly.disabled = false
  })

  it("すべての端末からのログアウトの確認を閉じ、ログアウトを送らない", async () => {
    const { rerender } = render(<AccountActions />)
    await act(async () => {
      fireEvent.click(screen.getByTestId("logout-all-devices-button"))
    })
    expect(screen.getByText("ログアウトする")).toBeInTheDocument()
    onlineOnly.disabled = true
    rerender(<AccountActions />)
    expect(screen.queryByText("ログアウトする")).toBeNull()
    expect(state.auth.logoutAllDevices).not.toHaveBeenCalled()
  })

  it("表示名の入力を閉じる", () => {
    const { rerender } = render(<AccountActions />)
    fireEvent.click(screen.getByTestId("change-display-name-button"))
    expect(screen.getByTestId("display-name-input")).toBeInTheDocument()
    onlineOnly.disabled = true
    rerender(<AccountActions />)
    expect(screen.queryByTestId("display-name-input")).toBeNull()
  })
})
