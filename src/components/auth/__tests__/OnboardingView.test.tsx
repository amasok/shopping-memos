import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, act, fireEvent, within } from "@testing-library/react"

/**
 * 表示名の設定の画面（#61 A4）
 */
const state = vi.hoisted(() => ({
  auth: {
    user: null as null | { id: string; name: string; email: string },
    status: "authenticated",
    refresh: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
  },
  replace: vi.fn(),
  mutateAsync: vi.fn(async (input: { name: string }) => ({ name: input.name })),
}))

vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => state.auth }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: state.replace }) }))
vi.mock("@/infrastructure/trpc/client", () => ({
  trpc: { identity: { updateProfile: { useMutation: () => ({ mutateAsync: state.mutateAsync, isPending: false }) } } },
}))

// ログアウトの前の未送信の数え（#62 O9 の D4）
const queue = vi.hoisted(() => ({ count: 0, wait: null as Promise<number> | null }))
vi.mock("@/lib/auth/deviceCleanup", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/deviceCleanup")>()),
  countQueue: async () => queue.wait ?? queue.count,
}))
vi.mock("@/contexts/SyncContext", () => ({ useSync: () => ({ engine: null, sync: async () => {} }) }))

import { UserDbTimeoutError } from "@/lib/auth/deviceCleanup"
import { OnboardingView } from "../OnboardingView"

const dialogProto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal?: () => void }
dialogProto.showModal ??= function (this: HTMLDialogElement) {
  this.setAttribute("open", "")
}
dialogProto.close ??= function (this: HTMLDialogElement) {
  this.removeAttribute("open")
}

beforeEach(() => {
  state.auth.user = { id: "u1", name: "", email: "a@example.com" }
  state.auth.status = "authenticated"
  state.auth.refresh.mockReset().mockResolvedValue(undefined)
  state.auth.logout.mockReset().mockResolvedValue(undefined)
  state.replace.mockReset()
  state.mutateAsync.mockReset().mockImplementation(async (input) => ({ name: input.name }))
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...window.location, origin: "http://localhost:3000" },
  })
})

async function submit(name: string) {
  fireEvent.change(screen.getByTestId("display-name-input"), { target: { value: name } })
  await act(async () => {
    fireEvent.click(screen.getByTestId("display-name-submit"))
  })
}

describe("表示名の設定の画面", () => {
  it("承認済みの文言が出る", () => {
    render(<OnboardingView callbackUrl={null} />)
    expect(screen.getByRole("heading", { name: "表示名を決めてください" })).toBeInTheDocument()
    expect(screen.getByText("グループのメンバー一覧に表示されます。あとから設定で変えられます")).toBeInTheDocument()
    expect(screen.getByTestId("display-name-submit")).toHaveTextContent("はじめる")
    expect(screen.getByTestId("onboarding-logout")).toHaveTextContent("ログアウト")
  })

  it("空白だけの表示名は保存できない", async () => {
    render(<OnboardingView callbackUrl={null} />)
    await submit("   ")
    expect(state.mutateAsync).not.toHaveBeenCalled()
    expect(screen.getByTestId("display-name-error")).toHaveTextContent("表示名を入力してください")
  })

  it("50 文字を超える表示名は保存できない", async () => {
    render(<OnboardingView callbackUrl={null} />)
    await submit("あ".repeat(51))
    expect(state.mutateAsync).not.toHaveBeenCalled()
    expect(screen.getByTestId("display-name-error")).toHaveTextContent("表示名は 50 文字までです")
  })

  it("表示名を入れると保存し、セッションを取り直す", async () => {
    render(<OnboardingView callbackUrl="/groups" />)
    await submit(" パパ ")
    expect(state.mutateAsync).toHaveBeenCalledWith({ name: "パパ" })
    expect(state.auth.refresh).toHaveBeenCalledTimes(1)
  })

  it("保存に失敗したら文言を出す", async () => {
    state.mutateAsync.mockRejectedValueOnce(new Error("network"))
    render(<OnboardingView callbackUrl={null} />)
    await submit("パパ")
    expect(screen.getByTestId("display-name-error")).toHaveTextContent("保存できませんでした。もう一度お試しください")
    expect(state.auth.refresh).not.toHaveBeenCalled()
  })

  it("表示名を入れると、ログインの前にいた画面に移る（表示名が入ったら戻り先へ）", () => {
    state.auth.user = { id: "u1", name: "パパ", email: "a@example.com" }
    render(<OnboardingView callbackUrl="/groups" />)
    expect(state.replace).toHaveBeenCalledWith("/groups")
  })

  it("戻り先が別のサイトならホームに移る", () => {
    state.auth.user = { id: "u1", name: "パパ", email: "a@example.com" }
    render(<OnboardingView callbackUrl="//evil.example/" />)
    expect(state.replace).toHaveBeenCalledWith("/")
  })

  it("ログインしていない人が開いたらホームに移る", () => {
    state.auth.user = null
    state.auth.status = "unauthenticated"
    render(<OnboardingView callbackUrl={null} />)
    expect(state.replace).toHaveBeenCalledWith("/")
  })

  it("読み込み中は移らない", () => {
    state.auth.user = null
    state.auth.status = "loading"
    render(<OnboardingView callbackUrl={null} />)
    expect(state.replace).not.toHaveBeenCalled()
  })

  it("表示名の設定の画面からログアウトできる（確認のあとに）", async () => {
    queue.count = 0
    render(<OnboardingView callbackUrl={null} />)
    await act(async () => {
      fireEvent.click(screen.getByTestId("onboarding-logout"))
    })
    await act(async () => {
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "ログアウト" }))
    })
    expect(state.auth.logout).toHaveBeenCalledTimes(1)
  })

  it("送っていない変更があれば件数を示して選ばせる（#62 O9 の D4）", async () => {
    queue.count = 2
    render(<OnboardingView callbackUrl={null} />)
    await act(async () => {
      fireEvent.click(screen.getByTestId("onboarding-logout"))
    })
    expect(screen.getByText("送っていない変更が 2 件あります。ログアウトすると失われます。")).toBeInTheDocument()
    expect(state.auth.logout).not.toHaveBeenCalled()
    queue.count = 0
  })

  it("件数を数えている間はログアウトを押せず、数えられなければ閉じて開き直す案内を出す（#354）", async () => {
    let fail: (error: Error) => void = () => {}
    queue.wait = new Promise<number>((_, reject) => (fail = reject))
    render(<OnboardingView callbackUrl={null} />)
    await act(async () => {
      fireEvent.click(screen.getByTestId("onboarding-logout"))
    })
    expect(screen.getByTestId("onboarding-logout")).toBeDisabled()
    await act(async () => fail(new UserDbTimeoutError()))
    queue.wait = null
    expect(screen.getByTestId("onboarding-logout")).toBeEnabled()
    expect(screen.getByTestId("onboarding-logout-error").textContent).toBe(
      "ログアウトできませんでした。ほかのタブとホーム画面のアプリを全部閉じて、開き直してください"
    )
    expect(state.auth.logout).not.toHaveBeenCalled()
  })

  it("ログアウトに失敗したら知らせる", async () => {
    queue.count = 0
    state.auth.logout.mockRejectedValue(new Error("500"))
    render(<OnboardingView callbackUrl={null} />)
    await act(async () => {
      fireEvent.click(screen.getByTestId("onboarding-logout"))
    })
    await act(async () => {
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "ログアウト" }))
    })
    expect(screen.getByTestId("onboarding-logout-error")).toBeInTheDocument()
  })
})

describe("表示名の設定の画面の外枠（#295）", () => {
  it("初回の表示名の画面の高さは dvh で決める", () => {
    const { container } = render(<OnboardingView callbackUrl={null} />)
    const outer = container.firstElementChild!
    expect(outer).toHaveClass("min-h-dvh")
    expect(outer).not.toHaveClass("min-h-screen")
  })

  it("初回の表示名の画面は上の safe-area の分だけ余白を持つ", () => {
    const { container } = render(<OnboardingView callbackUrl={null} />)
    expect(container.firstElementChild!.className).toMatch(/pt-\[[^\]]*env\(safe-area-inset-top\)[^\]]*\]/)
  })
})
