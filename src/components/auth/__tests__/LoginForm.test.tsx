import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, act, fireEvent } from "@testing-library/react"

/**
 * ログイン画面（#61 A3a 4.3）
 */
type PasskeyResult = { data?: unknown; error?: { status?: number; code?: string } | null }

const state = vi.hoisted(() => ({
  send: vi.fn(),
  signIn: vi.fn(),
  signInPasskey: vi.fn<(opts?: { autoFill?: boolean }) => Promise<PasskeyResult>>(),
  getToken: vi.fn(async () => "turnstile-token"),
  passkeyEnabled: false,
  webauthn: true,
  conditional: true,
  auth: { user: null, status: "unauthenticated" } as {
    user: null | { id: string; name: string; email: string }
    status: "authenticated" | "unauthenticated" | "loading"
    sessionKnown?: boolean
  },
}))

vi.mock("@/infrastructure/auth/client", () => ({
  authClient: {
    emailOtp: { sendVerificationOtp: state.send },
    signIn: { emailOtp: state.signIn, passkey: state.signInPasskey },
  },
}))
vi.mock("@/lib/featureFlags", () => ({ isPasskeyEnabled: () => state.passkeyEnabled }))
vi.mock("@/lib/auth/webauthnSupport", () => ({
  supportsWebAuthn: () => state.webauthn,
  supportsConditionalUI: async () => state.conditional,
}))
// sessionKnown を指定しなければ、loading のほかは状態が分かっている（取得のエラーがない）ことにする
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ ...state.auth, sessionKnown: state.auth.sessionKnown ?? state.auth.status !== "loading" }),
}))
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }) }))
vi.mock("../useTurnstile", () => ({
  useTurnstile: () => ({ containerRef: { current: null }, getToken: state.getToken }),
}))
// 対話型のウィジェットの代わり。押すとトークンを渡す
vi.mock("../TurnstileChallenge", () => ({
  TurnstileChallenge: ({ onToken, onError }: { onToken: (token: string) => void; onError: () => void }) => (
    <>
      <button type="button" data-testid="challenge-solve" onClick={() => onToken("challenge-token")}>
        solve
      </button>
      <button type="button" data-testid="challenge-error" onClick={() => onError()}>
        error
      </button>
    </>
  ),
}))

import { LoginForm, RESEND_COOLDOWN_SECONDS } from "../LoginForm"

let assign: ReturnType<typeof vi.fn>
let online = true

beforeEach(() => {
  state.send.mockReset().mockResolvedValue({ data: { success: true }, error: null })
  state.signIn.mockReset().mockResolvedValue({ data: { token: "t" }, error: null })
  state.getToken.mockClear()
  // 自動の候補の要求は、候補を選ぶまで終わらない
  state.signInPasskey.mockReset().mockImplementation(() => new Promise<PasskeyResult>(() => {}))
  state.passkeyEnabled = false
  state.webauthn = true
  state.conditional = true
  state.auth = { user: null, status: "unauthenticated" }
  assign = vi.fn()
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...window.location, origin: "http://localhost:3000", assign },
  })
  online = true
  Object.defineProperty(navigator, "onLine", { configurable: true, get: () => online })
})

afterEach(() => {
  vi.useRealTimers()
})

async function submitEmail(email = " Taro@Example.com ") {
  fireEvent.change(screen.getByTestId("login-email"), { target: { value: email } })
  await act(async () => {
    fireEvent.click(screen.getByTestId("login-send-code"))
  })
}

describe("ログイン画面", () => {
  it("ログイン画面に Google のボタンがない", () => {
    render(<LoginForm callbackUrl={null} />)
    expect(screen.queryByText(/Google\s*でログイン|Googleでログイン/)).toBeNull()
    expect(screen.getByTestId("login-email")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "コードを送信" })).toBeInTheDocument()
  })

  it("ログイン画面に移行の案内が出る", () => {
    render(<LoginForm callbackUrl={null} />)
    expect(
      screen.getByText("ログイン方法が変わりました。以前 Google で使っていた Gmail のアドレスを入力してください")
    ).toBeInTheDocument()
  })

  it("正規化したアドレスに、Turnstile のトークンを付けてコードを送り、コードの入力に切り替わる", async () => {
    render(<LoginForm callbackUrl={null} />)
    await submitEmail()
    expect(state.send).toHaveBeenCalledWith(
      { email: "taro@example.com", type: "sign-in" },
      { headers: { "x-turnstile-token": "turnstile-token" } }
    )
    expect(screen.getByTestId("login-code-sent")).toHaveTextContent("taro@example.com に 6 桁のコードを送信しました")
    const otp = screen.getByTestId("login-otp")
    expect(otp).toHaveAttribute("autocomplete", "one-time-code")
    expect(otp).toHaveAttribute("inputmode", "numeric")
  })

  it("形式が正しくないアドレスは送らずに文言を出す", async () => {
    render(<LoginForm callbackUrl={null} />)
    await submitEmail("たろう@example.com")
    expect(state.send).not.toHaveBeenCalled()
    expect(screen.getByTestId("login-error")).toHaveTextContent("メールアドレスの形式が正しくありません")
  })

  it("送信の失敗（IP の上限）は文言を出し、メールの入力に残る", async () => {
    state.send.mockResolvedValue({ data: null, error: { status: 429, code: "RATE_LIMITED" } })
    render(<LoginForm callbackUrl={null} />)
    await submitEmail()
    expect(screen.getByTestId("login-error")).toHaveTextContent("しばらく時間をおいてからお試しください")
    expect(screen.getByTestId("login-email")).toBeInTheDocument()
  })

  it("送信から 60 秒は再送できない", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false })
    render(<LoginForm callbackUrl={null} />)
    await submitEmail()
    const resend = screen.getByTestId("login-resend")
    expect(resend).toBeDisabled()
    expect(resend).toHaveTextContent(`再送信（${RESEND_COOLDOWN_SECONDS}秒後に有効）`)

    for (let i = 0; i < RESEND_COOLDOWN_SECONDS - 1; i++) {
      await act(async () => {
        vi.advanceTimersByTime(1000)
      })
    }
    expect(screen.getByTestId("login-resend")).toBeDisabled()
    await act(async () => {
      vi.advanceTimersByTime(1000)
    })
    expect(screen.getByTestId("login-resend")).toBeEnabled()
    expect(screen.getByTestId("login-resend")).toHaveTextContent(/^再送信$/)

    await act(async () => {
      fireEvent.click(screen.getByTestId("login-resend"))
    })
    expect(state.send).toHaveBeenCalledTimes(2)
    expect(state.getToken).toHaveBeenCalledTimes(2)
  })

  it("ログインに成功したら、戻り先を読み込み直す", async () => {
    render(<LoginForm callbackUrl="/groups" />)
    await submitEmail()
    fireEvent.change(screen.getByTestId("login-otp"), { target: { value: "12 34-56" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("login-submit"))
    })
    expect(state.signIn).toHaveBeenCalledWith({ email: "taro@example.com", otp: "123456" })
    expect(assign).toHaveBeenCalledWith("/groups")
  })

  it("戻り先が別のサイトならホームに移る", async () => {
    render(<LoginForm callbackUrl="//evil.example/" />)
    await submitEmail()
    fireEvent.change(screen.getByTestId("login-otp"), { target: { value: "123456" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("login-submit"))
    })
    expect(assign).toHaveBeenCalledWith("/")
  })

  it("まちがったコードには不一致の文言を出し、もう一度入力できる", async () => {
    state.signIn.mockResolvedValue({ data: null, error: { status: 400, code: "INVALID_OTP" } })
    render(<LoginForm callbackUrl={null} />)
    await submitEmail()
    fireEvent.change(screen.getByTestId("login-otp"), { target: { value: "000000" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("login-submit"))
    })
    expect(screen.getByTestId("login-error")).toHaveTextContent("コードが正しくありません")
    expect(screen.getByTestId("login-otp")).toBeEnabled()
    expect(assign).not.toHaveBeenCalled()
  })

  it("6 桁そろうまでログインは押せない", async () => {
    render(<LoginForm callbackUrl={null} />)
    await submitEmail()
    fireEvent.change(screen.getByTestId("login-otp"), { target: { value: "12345" } })
    expect(screen.getByTestId("login-submit")).toBeDisabled()
  })

  it("メールアドレスを変更でメールの入力に戻る", async () => {
    render(<LoginForm callbackUrl={null} />)
    await submitEmail()
    fireEvent.click(screen.getByTestId("login-change-email"))
    expect(screen.getByTestId("login-email")).toBeInTheDocument()
  })

  it("チャレンジが要るアドレスでは、対話型のウィジェットを出し、通ったらそのトークンで送り直す（#61 A3b）", async () => {
    state.send
      .mockResolvedValueOnce({ data: null, error: { status: 403, code: "TURNSTILE_CHALLENGE_REQUIRED" } })
      .mockResolvedValueOnce({ data: { success: true }, error: null })
    render(<LoginForm callbackUrl={null} />)
    await submitEmail()
    expect(screen.getByTestId("login-challenge")).toBeInTheDocument()
    expect(screen.getByTestId("login-error")).toHaveTextContent("確認のため、下の確認を完了してから送信してください")
    expect(screen.queryByTestId("login-code-sent")).toBeNull()

    await act(async () => {
      fireEvent.click(screen.getByTestId("challenge-solve"))
    })
    expect(state.send).toHaveBeenLastCalledWith(
      { email: "taro@example.com", type: "sign-in" },
      { headers: { "x-turnstile-token": "challenge-token", "x-turnstile-widget": "challenge" } }
    )
    expect(screen.getByTestId("login-code-sent")).toBeInTheDocument()
    expect(screen.queryByTestId("login-challenge")).toBeNull()
  })

  it("チャレンジを通したトークンでも、もう一度チャレンジが要ると言われたら、ウィジェットを出し直さずに読み込み直しを案内する", async () => {
    state.send.mockResolvedValue({ data: null, error: { status: 403, code: "TURNSTILE_CHALLENGE_REQUIRED" } })
    render(<LoginForm callbackUrl={null} />)
    await submitEmail()
    await act(async () => {
      fireEvent.click(screen.getByTestId("challenge-solve"))
    })
    expect(state.send).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId("login-challenge")).toBeNull()
    expect(screen.getByTestId("login-error")).toHaveTextContent(
      "確認に失敗しました。ページを読み込み直してから、もう一度お試しください"
    )
  })

  it("対話型のウィジェットがエラーになったら、読み込み直しを案内する", async () => {
    state.send.mockResolvedValueOnce({ data: null, error: { status: 403, code: "TURNSTILE_CHALLENGE_REQUIRED" } })
    render(<LoginForm callbackUrl={null} />)
    await submitEmail()
    await act(async () => {
      fireEvent.click(screen.getByTestId("challenge-error"))
    })
    expect(screen.queryByTestId("login-challenge")).toBeNull()
    expect(screen.getByTestId("login-error")).toHaveTextContent(
      "確認に失敗しました。ページを読み込み直してから、もう一度お試しください"
    )
  })

  it("再送信でチャレンジが要ると言われたときも、対話型のウィジェットを出す", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false })
    render(<LoginForm callbackUrl={null} />)
    await submitEmail()
    for (let i = 0; i < RESEND_COOLDOWN_SECONDS; i++) {
      await act(async () => {
        vi.advanceTimersByTime(1000)
      })
    }
    state.send.mockResolvedValueOnce({ data: null, error: { status: 403, code: "TURNSTILE_CHALLENGE_REQUIRED" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("login-resend"))
    })
    expect(screen.getByTestId("login-challenge")).toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByTestId("challenge-solve"))
    })
    expect(state.send).toHaveBeenLastCalledWith(
      { email: "taro@example.com", type: "sign-in" },
      { headers: { "x-turnstile-token": "challenge-token", "x-turnstile-widget": "challenge" } }
    )
    expect(screen.queryByTestId("login-challenge")).toBeNull()
  })

  it("オフラインではコードを送れない", async () => {
    online = false
    render(<LoginForm callbackUrl={null} />)
    expect(screen.getByTestId("login-offline")).toHaveTextContent("オフラインのためログインできません")
    expect(screen.getByTestId("login-send-code")).toBeDisabled()
  })

  it("オフラインになると「ログイン」も押せない", async () => {
    render(<LoginForm callbackUrl={null} />)
    await submitEmail()
    fireEvent.change(screen.getByTestId("login-otp"), { target: { value: "123456" } })
    expect(screen.getByTestId("login-submit")).toBeEnabled()
    online = false
    await act(async () => {
      window.dispatchEvent(new Event("offline"))
    })
    expect(screen.getByTestId("login-offline")).toBeInTheDocument()
    expect(screen.getByTestId("login-submit")).toBeDisabled()
  })
})

describe("ログイン画面のパスキー（#61 A5b 5.1。design の D7）", () => {
  beforeEach(() => {
    state.passkeyEnabled = true
  })

  /** マウント時の非同期の判定（Conditional UI に対応しているか）を流す */
  async function renderForm(props: Partial<{ callbackUrl: string | null; reauth: boolean }> = {}) {
    await act(async () => {
      render(<LoginForm callbackUrl={props.callbackUrl ?? null} reauth={props.reauth} />)
    })
  }

  function autoFillCalls() {
    return state.signInPasskey.mock.calls.filter(([opts]) => opts?.autoFill === true)
  }

  it("無効なときは画面にパスキーの UI が出ない（ボタンも候補の要求もない）", async () => {
    state.passkeyEnabled = false
    await renderForm()
    expect(screen.queryByTestId("passkey-login")).toBeNull()
    expect(screen.getByTestId("login-email")).toHaveAttribute("autocomplete", "username")
    expect(state.signInPasskey).not.toHaveBeenCalled()
  })

  it("有効なときは、移行の案内とメールの入力欄の間に「パスキーでログイン」が出る", async () => {
    await renderForm()
    const button = screen.getByTestId("passkey-login")
    expect(button).toHaveTextContent("パスキーでログイン")
    expect(button).toBeEnabled()
    const notice = screen.getByTestId("login-migration-notice")
    const input = screen.getByTestId("login-email")
    expect(notice.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(button.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("メールアドレスの入力欄でパスキーの候補を出す（autocomplete と autoFill の要求を 1 回）", async () => {
    await renderForm()
    expect(screen.getByTestId("login-email")).toHaveAttribute("autocomplete", "username webauthn")
    expect(autoFillCalls()).toHaveLength(1)
  })

  it("Conditional UI に対応していないブラウザでは、候補の要求をしない（ボタンは出る）", async () => {
    state.conditional = false
    await renderForm()
    expect(state.signInPasskey).not.toHaveBeenCalled()
    expect(screen.getByTestId("passkey-login")).toBeInTheDocument()
  })

  it.each([
    [{ status: 400, code: "ERROR_CEREMONY_ABORTED" }],
    [{ status: 400, code: "ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY" }],
    [{ status: 429 }],
    [{ status: 401, code: "AUTHENTICATION_FAILED" }],
  ])("自動の候補の要求が失敗しても（%o）何も出さない", async (error) => {
    state.signInPasskey.mockResolvedValue({ data: null, error })
    await renderForm()
    expect(autoFillCalls()).toHaveLength(1)
    expect(screen.queryByTestId("login-error")).toBeNull()
    expect(assign).not.toHaveBeenCalled()
  })

  it("候補から削除したパスキーを選ぶと、メールのコードでログインするよう案内する", async () => {
    state.signInPasskey.mockResolvedValue({ data: null, error: { status: 401, code: "PASSKEY_NOT_FOUND" } })
    await renderForm()
    expect(screen.getByTestId("login-error")).toHaveTextContent(
      "このパスキーは使えません。メールのコードでログインしてください"
    )
    expect(assign).not.toHaveBeenCalled()
  })

  it("自動の候補の要求が例外を投げても何も出さない", async () => {
    state.signInPasskey.mockRejectedValue(new Error("boom"))
    await renderForm()
    expect(screen.queryByTestId("login-error")).toBeNull()
  })

  it("候補のパスキーを選んでログインすると、戻り先を読み込み直す", async () => {
    state.signInPasskey.mockResolvedValue({ data: { session: {} }, error: null })
    await renderForm({ callbackUrl: "/groups/g1" })
    expect(assign).toHaveBeenCalledWith("/groups/g1")
  })

  it("「パスキーでログイン」でログインすると、ログインの前にいた画面に戻る", async () => {
    await renderForm({ callbackUrl: "/groups/g1" })
    state.signInPasskey.mockResolvedValue({ data: { session: {} }, error: null })
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-login"))
    })
    expect(state.signInPasskey).toHaveBeenLastCalledWith(expect.not.objectContaining({ autoFill: true }))
    expect(assign).toHaveBeenCalledWith("/groups/g1")
  })

  it("戻り先が別のオリジンなら、パスキーでログインしてもホームに移る", async () => {
    await renderForm({ callbackUrl: "https://evil.example.com/" })
    state.signInPasskey.mockResolvedValue({ data: { session: {} }, error: null })
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-login"))
    })
    expect(assign).toHaveBeenCalledWith("/")
  })

  it("パスキーを取り消すとメールでログインできると案内し、メールの入力欄は使える", async () => {
    await renderForm()
    state.signInPasskey.mockResolvedValue({
      data: null,
      error: { status: 400, code: "ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY" },
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-login"))
    })
    expect(screen.getByTestId("login-error")).toHaveTextContent(
      "パスキーでのログインを中止しました。メールでログインできます"
    )
    expect(assign).not.toHaveBeenCalled()
    expect(screen.getByTestId("login-email")).toBeEnabled()
    expect(screen.getByTestId("login-send-code")).toBeEnabled()
    expect(screen.getByTestId("passkey-login")).toBeEnabled()
  })

  it("サーバーにないパスキーでは、メールのコードでログインするよう案内する", async () => {
    await renderForm()
    state.signInPasskey.mockResolvedValue({ data: null, error: { status: 401, code: "PASSKEY_NOT_FOUND" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-login"))
    })
    expect(screen.getByTestId("login-error")).toHaveTextContent(
      "このパスキーは使えません。メールのコードでログインしてください"
    )
  })

  it("パスキーのログインが例外を投げたら、中止の案内を出す", async () => {
    await renderForm()
    state.signInPasskey.mockRejectedValue(new Error("network"))
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-login"))
    })
    expect(screen.getByTestId("login-error")).toHaveTextContent(
      "パスキーでのログインを中止しました。メールでログインできます"
    )
  })

  it("処理中は「パスキーでログイン」を押せない", async () => {
    await renderForm()
    let resolve: (r: PasskeyResult) => void = () => {}
    state.signInPasskey.mockImplementation(() => new Promise<PasskeyResult>((r) => (resolve = r)))
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-login"))
    })
    expect(screen.getByTestId("passkey-login")).toBeDisabled()
    await act(async () => {
      resolve({ data: null, error: { status: 400, code: "AUTH_CANCELLED" } })
    })
    expect(screen.getByTestId("passkey-login")).toBeEnabled()
  })

  it("オフラインではパスキーでログインできない", async () => {
    online = false
    await renderForm()
    expect(screen.getByTestId("passkey-login")).toBeDisabled()
  })

  it("WebAuthn に対応していないブラウザではボタンを出さず、メールのコードでログインできる", async () => {
    state.webauthn = false
    await renderForm()
    expect(screen.queryByTestId("passkey-login")).toBeNull()
    expect(state.signInPasskey).not.toHaveBeenCalled()
    await submitEmail()
    expect(state.send).toHaveBeenCalled()
  })

  it("ログインし直すときは今のユーザーのアドレスに固定され、パスキーのボタンも候補の要求も出ない", async () => {
    state.auth = { user: { id: "u1", name: "太郎", email: "taro@example.com" }, status: "authenticated" }
    await renderForm({ reauth: true, callbackUrl: "/settings" })
    const input = screen.getByTestId("login-email")
    expect(input).toHaveValue("taro@example.com")
    expect(input).toHaveAttribute("readonly")
    expect(input).toHaveAttribute("autocomplete", "username")
    expect(screen.queryByTestId("passkey-login")).toBeNull()
    expect(state.signInPasskey).not.toHaveBeenCalled()

    // 書き換えようとしても、今のユーザーのアドレスに送る
    fireEvent.change(input, { target: { value: "other@example.com" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("login-send-code"))
    })
    expect(state.send).toHaveBeenCalledWith(
      { email: "taro@example.com", type: "sign-in" },
      { headers: { "x-turnstile-token": "turnstile-token" } }
    )
  })

  it("ログインし直すモードで、ログインの状態を確かめている間は候補の要求を始めない", async () => {
    state.auth = { user: null, status: "loading" }
    await renderForm({ reauth: true })
    expect(screen.queryByTestId("passkey-login")).toBeNull()
    expect(state.signInPasskey).not.toHaveBeenCalled()
  })

  it("ログインし直すモードで、ログインの状態の取得がエラーになったら、固定が外れたまま送らずにエラーを出す（#266）", async () => {
    // 通信やサーバーのエラー: AuthContext は user なし・unauthenticated・sessionKnown false を返す
    state.auth = { user: null, status: "unauthenticated", sessionKnown: false }
    await renderForm({ reauth: true, callbackUrl: "/settings" })
    expect(screen.getByTestId("login-session-unknown")).toHaveTextContent("ログインの状態を確認できませんでした")
    expect(screen.queryByTestId("passkey-login")).toBeNull()
    expect(state.signInPasskey).not.toHaveBeenCalled()
    expect(screen.getByTestId("login-send-code")).toBeDisabled()
    fireEvent.change(screen.getByTestId("login-email"), { target: { value: "other@example.com" } })
    await act(async () => {
      fireEvent.submit(screen.getByTestId("login-email").closest("form")!)
    })
    expect(state.send).not.toHaveBeenCalled()
  })

  it("ログインし直すモードで、ログインの状態を確かめている間はコードを送れない（エラーは出さない）", async () => {
    state.auth = { user: null, status: "loading", sessionKnown: false }
    await renderForm({ reauth: true })
    expect(screen.getByTestId("login-send-code")).toBeDisabled()
    expect(screen.queryByTestId("login-session-unknown")).toBeNull()
  })

  it("通常のモードでは、ログインの状態の取得がエラーでもコードを送れる", async () => {
    state.auth = { user: null, status: "unauthenticated", sessionKnown: false }
    await renderForm()
    expect(screen.queryByTestId("login-session-unknown")).toBeNull()
    expect(screen.getByTestId("login-send-code")).toBeEnabled()
    expect(screen.getByTestId("passkey-login")).toBeInTheDocument()
  })

  it("「パスキーでログイン」を取り消したら、入力欄の候補の要求を始め直す（#266）", async () => {
    await renderForm()
    expect(autoFillCalls()).toHaveLength(1)
    state.signInPasskey.mockImplementation(async (opts) =>
      opts?.autoFill ? new Promise<PasskeyResult>(() => {}) : { data: null, error: { status: 400, code: "ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY" } }
    )
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-login"))
    })
    expect(autoFillCalls()).toHaveLength(2)
  })

  it("「パスキーでログイン」が例外を投げたときも、入力欄の候補の要求を始め直す", async () => {
    await renderForm()
    state.signInPasskey.mockImplementation(async (opts) => {
      if (opts?.autoFill) return new Promise<PasskeyResult>(() => {})
      throw new Error("NotAllowedError")
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-login"))
    })
    expect(autoFillCalls()).toHaveLength(2)
  })

  it("「パスキーでログイン」でログインできたら、候補の要求は始め直さない", async () => {
    await renderForm()
    state.signInPasskey.mockImplementation(async (opts) =>
      opts?.autoFill ? new Promise<PasskeyResult>(() => {}) : { data: { session: {} }, error: null }
    )
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-login"))
    })
    expect(assign).toHaveBeenCalled()
    expect(autoFillCalls()).toHaveLength(1)
  })

  it("ログインし直すモードでも、ログインしていなければ通常のモードと同じ", async () => {
    state.auth = { user: null, status: "unauthenticated" }
    await renderForm({ reauth: true })
    expect(screen.getByTestId("passkey-login")).toBeInTheDocument()
    expect(screen.getByTestId("login-email")).not.toHaveAttribute("readonly")
    expect(autoFillCalls()).toHaveLength(1)
  })
})
