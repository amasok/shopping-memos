import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, act, fireEvent } from "@testing-library/react"

/**
 * ログイン画面: 壊しにいく側のテスト（#266）
 * ログインし直すモードの loading → エラー → 回復の遷移と、候補の要求（autoFill）の始め直し
 */
type PasskeyResult = { data?: unknown; error?: { status?: number; code?: string } | null }
type AuthState = {
  user: null | { id: string; name: string; email: string }
  status: "authenticated" | "unauthenticated" | "loading"
  sessionKnown: boolean
}

const state = vi.hoisted(() => ({
  send: vi.fn(),
  signInPasskey: vi.fn<(opts?: { autoFill?: boolean }) => Promise<PasskeyResult>>(),
  auth: { user: null, status: "unauthenticated", sessionKnown: true } as AuthState,
}))

vi.mock("@/infrastructure/auth/client", () => ({
  authClient: {
    emailOtp: { sendVerificationOtp: state.send },
    signIn: { emailOtp: vi.fn(), passkey: state.signInPasskey },
  },
}))
vi.mock("@/lib/featureFlags", () => ({ isPasskeyEnabled: () => true }))
vi.mock("@/lib/auth/webauthnSupport", () => ({
  supportsWebAuthn: () => true,
  supportsConditionalUI: async () => true,
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => state.auth }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }) }))
vi.mock("../useTurnstile", () => ({
  useTurnstile: () => ({ containerRef: { current: null }, getToken: async () => "t" }),
}))
vi.mock("../TurnstileChallenge", () => ({ TurnstileChallenge: () => null }))

import { LoginForm } from "../LoginForm"

const taro = { id: "u1", name: "太郎", email: "taro@example.com" }
const pending = () => new Promise<PasskeyResult>(() => {})
const CANCELLED: PasskeyResult = { data: null, error: { status: 400, code: "ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY" } }
let assign: ReturnType<typeof vi.fn>

beforeEach(() => {
  state.send.mockReset().mockResolvedValue({ data: { success: true }, error: null })
  state.signInPasskey.mockReset().mockImplementation(pending)
  state.auth = { user: null, status: "unauthenticated", sessionKnown: true }
  assign = vi.fn()
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...window.location, origin: "http://localhost:3000", assign },
  })
  Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true })
})

const autoFillCalls = () => state.signInPasskey.mock.calls.filter(([o]) => o?.autoFill === true)
const buttonCalls = () => state.signInPasskey.mock.calls.filter(([o]) => !o?.autoFill)

async function renderForm(reauth: boolean) {
  let r!: ReturnType<typeof render>
  await act(async () => {
    r = render(<LoginForm callbackUrl="/settings" reauth={reauth} />)
  })
  const again = async () => {
    await act(async () => r.rerender(<LoginForm callbackUrl="/settings" reauth={reauth} />))
  }
  return { ...r, again }
}

async function submitForm(email?: string) {
  if (email !== undefined) fireEvent.change(screen.getByTestId("login-email"), { target: { value: email } })
  await act(async () => {
    fireEvent.submit(screen.getByTestId("login-email").closest("form")!)
  })
}

describe("ログインし直すモード: loading → エラー → 回復（#266）", () => {
  it("loading のあいだはエラーを出さず送れない → 取得のエラーでエラーを出して送れない → 回復したら固定されたアドレスに送れる", async () => {
    state.auth = { user: null, status: "loading", sessionKnown: false }
    const { again } = await renderForm(true)
    expect(screen.queryByTestId("login-session-unknown")).toBeNull()
    expect(screen.getByTestId("login-send-code")).toBeDisabled()
    await submitForm("other@example.com")
    expect(state.send).not.toHaveBeenCalled()

    state.auth = { user: null, status: "unauthenticated", sessionKnown: false }
    await again()
    expect(screen.getByTestId("login-session-unknown")).toBeInTheDocument()
    expect(screen.getByTestId("login-send-code")).toBeDisabled()
    expect(screen.queryByTestId("passkey-login")).toBeNull()
    await submitForm("other@example.com")
    expect(state.send).not.toHaveBeenCalled()
    expect(autoFillCalls()).toHaveLength(0)

    state.auth = { user: taro, status: "authenticated", sessionKnown: true }
    await again()
    expect(screen.queryByTestId("login-session-unknown")).toBeNull()
    expect(screen.getByTestId("login-send-code")).toBeEnabled()
    expect(screen.getByTestId("login-email")).toHaveValue("taro@example.com")
    await submitForm("other@example.com")
    expect(state.send).toHaveBeenCalledTimes(1)
    expect(state.send.mock.calls[0][0]).toEqual({ email: "taro@example.com", type: "sign-in" })
  })

  it("エラーのあと、ログインしていないと分かって回復したら、パスキーのボタンと候補の要求がちょうど 1 回出る", async () => {
    state.auth = { user: null, status: "unauthenticated", sessionKnown: false }
    const { again } = await renderForm(true)
    expect(autoFillCalls()).toHaveLength(0)
    state.auth = { user: null, status: "unauthenticated", sessionKnown: true }
    await again()
    await again()
    expect(screen.getByTestId("passkey-login")).toBeInTheDocument()
    expect(screen.queryByTestId("login-session-unknown")).toBeNull()
    expect(autoFillCalls()).toHaveLength(1)
  })

  it("回復したあとにまたエラーに戻ったら、また送れなくなる（候補の要求は増えない）", async () => {
    state.auth = { user: taro, status: "authenticated", sessionKnown: true }
    const { again } = await renderForm(true)
    state.auth = { user: null, status: "unauthenticated", sessionKnown: false }
    await again()
    expect(screen.getByTestId("login-send-code")).toBeDisabled()
    await submitForm("other@example.com")
    expect(state.send).not.toHaveBeenCalled()
    expect(autoFillCalls()).toHaveLength(0)
  })

  it("エラー中は、Enter（フォームの送信）でも別のアドレスに送れない", async () => {
    state.auth = { user: null, status: "unauthenticated", sessionKnown: false }
    await renderForm(true)
    await submitForm("attacker@example.com")
    await submitForm("attacker@example.com")
    expect(state.send).not.toHaveBeenCalled()
  })

  it("通常のモードでは、sessionKnown が false でも loading でも送れる（影響しない）", async () => {
    state.auth = { user: null, status: "loading", sessionKnown: false }
    await renderForm(false)
    expect(screen.queryByTestId("login-session-unknown")).toBeNull()
    expect(screen.getByTestId("login-send-code")).toBeEnabled()
    await submitForm("a@example.com")
    expect(state.send).toHaveBeenCalledTimes(1)
  })
})

describe("候補の要求（autoFill）の始め直し（#266）", () => {
  it("ボタンを続けて 2 回取り消すと、そのたびに 1 回ずつ始め直す（合計 3 回・重ならない）", async () => {
    const { again } = await renderForm(false)
    expect(autoFillCalls()).toHaveLength(1)
    state.signInPasskey.mockImplementation(async (o) => (o?.autoFill ? pending() : CANCELLED))
    for (const expected of [2, 3]) {
      await act(async () => {
        fireEvent.click(screen.getByTestId("passkey-login"))
      })
      expect(autoFillCalls()).toHaveLength(expected)
    }
    expect(buttonCalls()).toHaveLength(2)
    // 無関係な再描画では増えない
    await again()
    await again()
    expect(autoFillCalls()).toHaveLength(3)
  })

  it("始め直した要求が「ボタンの要求より先」に始まらない（ボタンの要求が返ったあとに始まる）", async () => {
    await renderForm(false)
    const order: string[] = []
    state.signInPasskey.mockImplementation(async (o) => {
      order.push(o?.autoFill ? "auto" : "button")
      return o?.autoFill ? pending() : CANCELLED
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-login"))
    })
    expect(order).toEqual(["button", "auto"])
  })

  it("始め直した候補の要求で選んだら、そのまま戻り先へ移る", async () => {
    await renderForm(false)
    let n = 0
    state.signInPasskey.mockImplementation(async (o) => {
      if (!o?.autoFill) return CANCELLED
      return ++n === 1 ? { data: { session: {} }, error: null } : pending()
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-login"))
    })
    expect(assign).toHaveBeenCalledWith("/settings")
  })

  it("429 などで失敗したときも、エラーを出したうえで候補の要求を始め直す", async () => {
    await renderForm(false)
    state.signInPasskey.mockImplementation(async (o) => (o?.autoFill ? pending() : { data: null, error: { status: 429 } }))
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-login"))
    })
    expect(screen.getByTestId("login-error")).toBeInTheDocument()
    expect(autoFillCalls()).toHaveLength(2)
    expect(assign).not.toHaveBeenCalled()
  })

  it("ボタンで成功したときは始め直さず、連打しても要求は 1 回だけ", async () => {
    await renderForm(false)
    let resolve!: (r: PasskeyResult) => void
    state.signInPasskey.mockImplementation((o) => (o?.autoFill ? pending() : new Promise<PasskeyResult>((r) => (resolve = r))))
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-login"))
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-login"))
    })
    expect(buttonCalls()).toHaveLength(1)
    await act(async () => resolve({ data: { session: {} }, error: null }))
    expect(assign).toHaveBeenCalledTimes(1)
    expect(autoFillCalls()).toHaveLength(1)
  })

  it("アンマウントのあとにボタンの要求が失敗して返っても、候補の要求は始まらない", async () => {
    const { unmount } = await renderForm(false)
    let resolve!: (r: PasskeyResult) => void
    state.signInPasskey.mockImplementation((o) => (o?.autoFill ? pending() : new Promise<PasskeyResult>((r) => (resolve = r))))
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-login"))
    })
    unmount()
    await act(async () => resolve(CANCELLED))
    expect(autoFillCalls()).toHaveLength(1)
  })

  it("ボタンの要求が例外を投げたときも始め直し、エラーを出す", async () => {
    await renderForm(false)
    state.signInPasskey.mockImplementation(async (o) => {
      if (o?.autoFill) return pending()
      throw new Error("NotAllowedError")
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-login"))
    })
    expect(autoFillCalls()).toHaveLength(2)
    expect(screen.getByTestId("login-error")).toBeInTheDocument()
  })

  it("戻り先（callbackUrl）が変わって再描画されても、候補の要求は増えない", async () => {
    const { rerender } = await renderForm(false)
    await act(async () => rerender(<LoginForm callbackUrl="/other" reauth={false} />))
    await act(async () => rerender(<LoginForm callbackUrl={null} reauth={false} />))
    expect(autoFillCalls()).toHaveLength(1)
  })
})
