import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, act, fireEvent } from "@testing-library/react"

/**
 * パスキーの登録を勧めるボトムシート（#61 A5b 6.1。design の D8）
 */
type ApiResult = { data?: unknown; error?: { code?: string; message?: string } | null }
type TestUser = { id: string; name: string; email: string }

const state = vi.hoisted(() => ({
  enabled: true,
  platform: true,
  auth: {
    user: null as TestUser | null,
    status: "unauthenticated" as "authenticated" | "unauthenticated" | "loading",
    sessionCreatedAt: null as Date | null,
  },
  merge: { isMergeCompleted: true, error: null as string | null },
  pathname: "/",
  list: {
    data: [] as { id: string }[] | null,
    isPending: false,
    error: null as unknown,
  },
  useListPasskeys: vi.fn(),
  addPasskey: vi.fn<(opts: { name: string }) => Promise<ApiResult>>(),
}))

vi.mock("@/lib/featureFlags", () => ({ isPasskeyEnabled: () => state.enabled }))
vi.mock("@/lib/auth/webauthnSupport", () => ({ hasPlatformAuthenticator: async () => state.platform }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => state.auth }))
vi.mock("@/contexts/DataMergeContext", () => ({ useDataMerge: () => state.merge }))
vi.mock("next/navigation", () => ({ usePathname: () => state.pathname }))
vi.mock("@/infrastructure/auth/client", () => ({
  authClient: {
    useListPasskeys: () => {
      state.useListPasskeys()
      return state.list
    },
    passkey: { addPasskey: state.addPasskey },
  },
}))

import { PasskeyPrompt, passkeyPromptDismissedKey } from "../PasskeyPrompt"

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1"
const TITLE = "次回からパスキーで簡単にログインできます"

const taro: TestUser = { id: "u1", name: "太郎", email: "taro@example.com" }
const hanako: TestUser = { id: "u2", name: "花子", email: "hanako@example.com" }

function loginAs(user: TestUser, createdAt: Date = new Date()) {
  state.auth = { user, status: "authenticated", sessionCreatedAt: createdAt }
}

async function renderPrompt() {
  let result!: ReturnType<typeof render>
  await act(async () => {
    result = render(<PasskeyPrompt />)
  })
  return result
}

beforeEach(() => {
  state.enabled = true
  state.platform = true
  state.auth = { user: null, status: "unauthenticated", sessionCreatedAt: null }
  state.merge = { isMergeCompleted: true, error: null }
  state.pathname = "/"
  state.list = { data: [], isPending: false, error: null }
  state.useListPasskeys.mockReset()
  state.addPasskey.mockReset().mockResolvedValue({ data: {}, error: null })
  localStorage.clear()
  Object.defineProperty(navigator, "userAgent", { configurable: true, value: IPHONE_UA })
})

afterEach(() => {
  vi.useRealTimers()
})

describe("パスキーの登録を勧めるボトムシート", () => {
  it("パスキーのないユーザーがログインすると登録を勧める", async () => {
    loginAs(taro)
    await renderPrompt()
    expect(screen.getByTestId("bottom-sheet-title")).toHaveTextContent(TITLE)
    expect(screen.getByText("Face ID や指紋、画面のロックでログインできます")).toBeInTheDocument()
    expect(screen.getByTestId("passkey-prompt-register")).toHaveTextContent("パスキーを登録")
    expect(screen.getByTestId("passkey-prompt-later")).toHaveTextContent("あとで")
  })

  it("表示名の設定の後に登録を勧める（表示名が空の間と、表示名の設定の画面では出さない）", async () => {
    loginAs({ ...taro, name: "" })
    state.pathname = "/onboarding"
    const { rerender } = await renderPrompt()
    expect(screen.queryByText(TITLE)).toBeNull()

    // 表示名を保存した（まだ表示名の設定の画面にいる）
    loginAs(taro)
    await act(async () => rerender(<PasskeyPrompt />))
    expect(screen.queryByText(TITLE)).toBeNull()

    // 移った先の画面で出る
    state.pathname = "/groups"
    await act(async () => rerender(<PasskeyPrompt />))
    expect(screen.getByText(TITLE)).toBeInTheDocument()
  })

  it.each(["/login", "/onboarding", "/~offline"])("%s では出さない", async (path) => {
    loginAs(taro)
    state.pathname = path
    await renderPrompt()
    expect(screen.queryByText(TITLE)).toBeNull()
  })

  it("ゲストのデータの取り込みが片づくまでは出さない（取り込みの失敗で片づいたら出す）", async () => {
    loginAs(taro)
    state.merge = { isMergeCompleted: false, error: null }
    const { rerender } = await renderPrompt()
    expect(screen.queryByText(TITLE)).toBeNull()

    state.merge = { isMergeCompleted: false, error: "failed" }
    await act(async () => rerender(<PasskeyPrompt />))
    expect(screen.getByText(TITLE)).toBeInTheDocument()
  })

  it("ボトムシートからパスキーを登録できる（端末の種類の名前で登録し、閉じて完了を知らせる）", async () => {
    loginAs(taro)
    await renderPrompt()
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-prompt-register"))
    })
    expect(state.addPasskey).toHaveBeenCalledWith(expect.objectContaining({ name: "iPhone" }))
    expect(screen.queryByTestId("passkey-prompt-register")).toBeNull()
    expect(screen.getByTestId("passkey-prompt-registered")).toHaveTextContent("パスキーを登録しました")
    // 登録しただけでは「あとで」は覚えない
    expect(localStorage.getItem(passkeyPromptDismissedKey("u1"))).toBeNull()
  })

  it("登録の完了の知らせは、しばらくすると消える", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    loginAs(taro)
    await renderPrompt()
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-prompt-register"))
    })
    expect(screen.getByTestId("passkey-prompt-registered")).toBeInTheDocument()
    await act(async () => {
      vi.advanceTimersByTime(5000)
    })
    expect(screen.queryByTestId("passkey-prompt-registered")).toBeNull()
  })

  it.each([
    ["ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY", "パスキーの登録を中止しました"],
    ["ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED", "この端末のパスキーはもう登録されています"],
    ["PASSKEY_LIMIT", "パスキーの登録の上限に達しました。しばらく時間をおいてください"],
  ])("登録を取り消す・断られる（%s）と、文言を出して開いたままにする", async (code, message) => {
    state.addPasskey.mockResolvedValue({ data: null, error: { code } })
    loginAs(taro)
    await renderPrompt()
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-prompt-register"))
    })
    expect(screen.getByTestId("passkey-prompt-error")).toHaveTextContent(message)
    expect(screen.getByTestId("passkey-prompt-register")).toBeEnabled()
    expect(screen.queryByTestId("passkey-prompt-registered")).toBeNull()
  })

  it("登録が例外を投げても、中止の文言を出して開いたままにする", async () => {
    state.addPasskey.mockRejectedValue(new Error("boom"))
    loginAs(taro)
    await renderPrompt()
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-prompt-register"))
    })
    expect(screen.getByTestId("passkey-prompt-error")).toHaveTextContent("パスキーの登録を中止しました")
    expect(screen.getByTestId("passkey-prompt-register")).toBeInTheDocument()
  })

  it("登録の処理中はボタンを押せない", async () => {
    let resolve: (r: ApiResult) => void = () => {}
    state.addPasskey.mockImplementation(() => new Promise<ApiResult>((r) => (resolve = r)))
    loginAs(taro)
    await renderPrompt()
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-prompt-register"))
    })
    expect(screen.getByTestId("passkey-prompt-register")).toBeDisabled()
    expect(screen.getByTestId("passkey-prompt-later")).toBeDisabled()
    fireEvent.click(screen.getByTestId("passkey-prompt-register"))
    expect(state.addPasskey).toHaveBeenCalledTimes(1)
    await act(async () => resolve({ data: {}, error: null }))
  })

  it("あとでを押すと次からは勧めない（この端末にユーザーごとに覚える）", async () => {
    loginAs(taro)
    const first = await renderPrompt()
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-prompt-later"))
    })
    expect(screen.queryByTestId("passkey-prompt-register")).toBeNull()
    expect(localStorage.getItem(passkeyPromptDismissedKey("u1"))).not.toBeNull()
    first.unmount()

    // ログアウトしてから、同じユーザーでもう一度ログインする
    loginAs(taro, new Date())
    await renderPrompt()
    expect(screen.queryByText(TITLE)).toBeNull()
  })

  it("ほかのユーザーのあとでは引き継がない", async () => {
    localStorage.setItem(passkeyPromptDismissedKey("u1"), "1")
    loginAs(hanako)
    await renderPrompt()
    expect(screen.getByText(TITLE)).toBeInTheDocument()
  })

  it("閉じるのボタンでは、その場で閉じるだけで「あとで」は覚えない", async () => {
    loginAs(taro)
    await renderPrompt()
    await act(async () => {
      fireEvent.click(screen.getByTestId("bottom-sheet-close"))
    })
    expect(screen.queryByTestId("passkey-prompt-register")).toBeNull()
    expect(localStorage.getItem(passkeyPromptDismissedKey("u1"))).toBeNull()
  })

  it("パスキーのあるユーザーには勧めない", async () => {
    state.list = { data: [{ id: "pk1" }], isPending: false, error: null }
    loginAs(taro)
    await renderPrompt()
    expect(screen.queryByText(TITLE)).toBeNull()
  })

  it("パスキーのあるユーザーが設定画面でパスキーを全部消しても、その場では勧めない", async () => {
    state.list = { data: [{ id: "pk1" }], isPending: false, error: null }
    loginAs(taro)
    const { rerender } = await renderPrompt()
    state.list = { data: [], isPending: false, error: null }
    await act(async () => rerender(<PasskeyPrompt />))
    expect(screen.queryByText(TITLE)).toBeNull()
  })

  it("パスキーの一覧を読めない・読み込み中のときは勧めない", async () => {
    loginAs(taro)
    state.list = { data: null, isPending: true, error: null }
    const { rerender } = await renderPrompt()
    expect(screen.queryByText(TITLE)).toBeNull()
    state.list = { data: null, isPending: false, error: { status: 500 } }
    await act(async () => rerender(<PasskeyPrompt />))
    expect(screen.queryByText(TITLE)).toBeNull()
  })

  it("ログインから 10 分を過ぎたセッションでは勧めない", async () => {
    loginAs(taro, new Date(Date.now() - 11 * 60 * 1000))
    await renderPrompt()
    expect(screen.queryByText(TITLE)).toBeNull()
  })

  it("プラットフォームの認証器のない端末では勧めない（一覧も取りにいかない）", async () => {
    state.platform = false
    loginAs(taro)
    await renderPrompt()
    expect(screen.queryByText(TITLE)).toBeNull()
    expect(state.useListPasskeys).not.toHaveBeenCalled()
  })

  it("無効なときは出さず、一覧も取りにいかない", async () => {
    state.enabled = false
    loginAs(taro)
    await renderPrompt()
    expect(screen.queryByText(TITLE)).toBeNull()
    expect(state.useListPasskeys).not.toHaveBeenCalled()
  })

  it("ログインしていなければ出さず、一覧も取りにいかない", async () => {
    await renderPrompt()
    expect(screen.queryByText(TITLE)).toBeNull()
    expect(state.useListPasskeys).not.toHaveBeenCalled()
  })

  it("別のユーザーに切り替わったら、前のユーザーで閉じたことは引き継がない", async () => {
    loginAs(taro)
    const { rerender } = await renderPrompt()
    await act(async () => {
      fireEvent.click(screen.getByTestId("bottom-sheet-close"))
    })
    expect(screen.queryByText(TITLE)).toBeNull()

    loginAs(hanako)
    await act(async () => rerender(<PasskeyPrompt />))
    expect(screen.getByText(TITLE)).toBeInTheDocument()
  })
})

describe("PasskeyPrompt の登録の知らせの位置（#295）", () => {
  it("下のナビの上の知らせは下のナビに重ならない", async () => {
    loginAs(taro)
    await renderPrompt()
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-prompt-register"))
    })
    const notice = screen.getByTestId("passkey-prompt-registered")
    expect(notice).toHaveClass("bottom-[calc(var(--bottom-nav-h)+1rem)]")
    // シート（z-50）の文を隠さない
    expect(notice).toHaveClass("z-40")
    expect(notice).not.toHaveClass("z-50")
    expect(notice).not.toHaveClass("bottom-20")
  })
})
