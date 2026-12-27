import { useEffect, useState } from "react"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { serverError } from "@/components/features/groups/__tests__/inviteTestkit"
import { SESSION_NOT_FRESH } from "@/lib/auth/passkey"
import { SESSION_USER_CHANGED } from "@/shared/schemas/e2ee"
import { EMAIL_CHANGE_ERRORS } from "@/shared/schemas/emailChange"

/** ログイン用のメールアドレスの変更の画面（#462 の段階 2） */
const h = vi.hoisted(() => ({
  isOffline: false,
  isPasskeyEnabled: true,
  supportsWebAuthn: true,
  /** サーバーにある今のアドレス（refresh で画面に届く） */
  serverEmail: "old@example.com",
  showEmail: (() => {}) as (email: string) => void,
  refresh: vi.fn(),
  start: vi.fn(),
  confirm: vi.fn(),
  listPasskeys: vi.fn(),
  signInWithPasskey: vi.fn(),
  addPendingPrf: vi.fn(),
  push: vi.fn(),
}))
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: h.push }) }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ refresh: h.refresh }) }))
vi.mock("@/hooks/useOnlineOnly", () => ({
  useOnlineOnly: () => ({ disabled: h.isOffline, hint: h.isOffline ? "オンラインのときに使えます" : null }),
}))
vi.mock("@/infrastructure/trpc/client", () => {
  const client = { emailChange: { start: { mutate: h.start }, confirm: { mutate: h.confirm } } }
  return { trpc: { useUtils: () => ({ client }) } }
})
vi.mock("@/infrastructure/auth/client", () => ({ authClient: { passkey: { listUserPasskeys: h.listPasskeys } } }))
vi.mock("@/lib/auth/webauthnSupport", () => ({ supportsWebAuthn: () => h.supportsWebAuthn }))
vi.mock("@/lib/featureFlags", () => ({ isPasskeyEnabled: () => h.isPasskeyEnabled }))
vi.mock("@/modules/e2ee/application/client/keyVault", () => ({ keyVault: { addPendingPrf: h.addPendingPrf } }))
vi.mock("@/modules/e2ee/infrastructure/webauthnPrf", () => ({ signInWithPasskey: h.signInWithPasskey }))

import { ChangeEmailForm, RESEND_COOLDOWN_MS } from "../ChangeEmailForm"

/** 画面が知っているアドレスは、refresh が通ったときだけ、サーバーの値になる */
function Harness() {
  const [email, setEmail] = useState("old@example.com")
  useEffect(() => {
    h.showEmail = setEmail
  }, [])
  return <ChangeEmailForm userId="u1" currentEmail={email} />
}

const NEW = "new@example.com"
const networkError = () => new Error("Failed to fetch")
const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } })
const click = (testId: string) => act(async () => fireEvent.click(screen.getByTestId(testId)))
const clickLabel = (name: string) => act(async () => fireEvent.click(screen.getByRole("button", { name })))
async function send(email = NEW) {
  type("change-email-input", email)
  await click("change-email-send")
}
async function enter(code = "123456") {
  type("change-email-code", code)
  await click("change-email-confirm")
}
async function openCodeStep() {
  const view = render(<Harness />)
  await send()
  return view
}
const errorText = () => screen.getByTestId("change-email-error")

beforeAll(() => {
  // jsdom の <dialog> は showModal / close を持たないことがある
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal?: () => void }
  proto.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute("open", "")
  }
  proto.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute("open")
  }
})
beforeEach(() => {
  h.isOffline = false
  h.isPasskeyEnabled = true
  h.supportsWebAuthn = true
  h.serverEmail = "old@example.com"
  h.refresh.mockReset().mockImplementation(async () => h.showEmail(h.serverEmail))
  h.start.mockReset().mockResolvedValue({ success: true })
  h.confirm.mockReset().mockImplementation(async ({ newEmail }: { newEmail: string }) => {
    h.serverEmail = newEmail
    return { success: true }
  })
  h.listPasskeys.mockReset().mockResolvedValue({ data: [{ id: "p1" }], error: null })
  h.signInWithPasskey.mockReset().mockResolvedValue({ error: null, userId: "u1", prf: null })
  h.addPendingPrf.mockReset()
  h.push.mockReset()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("変える流れ", () => {
  it("変える前に、ほかの端末のログアウトと、前のアドレスでログインしたときのことを伝える", () => {
    render(<Harness />)
    const about = screen.getByTestId("change-email-about")
    expect(about).toHaveTextContent("ほかの端末はログアウトします")
    expect(about).toHaveTextContent("前のアドレスでログインすると、別の新しいアカウントになり")
    expect(about).toHaveTextContent("先にパスキーを登録しておくと")
    expect(screen.getByTestId("change-email-current")).toHaveTextContent("old@example.com")
  })

  it("正規化したアドレスに送り、コードを入れると、新しいアドレスの完了が出て、設定に戻れる", async () => {
    render(<Harness />)
    await send("  New@Example.com ")
    expect(h.start).toHaveBeenCalledWith({ expectedUserId: "u1", newEmail: NEW })
    expect(screen.getByTestId("change-email-sent")).toHaveTextContent(`${NEW} に 6 桁のコードを送りました`)
    expect(screen.getByText(/迷惑メールのフォルダ/)).toBeInTheDocument()
    const input = screen.getByTestId("change-email-code")
    expect(input).toHaveFocus()
    expect(input).toHaveAttribute("autocomplete", "one-time-code")
    expect(input).toHaveAttribute("inputmode", "numeric")

    await enter("１２３ 456")
    expect(h.confirm).toHaveBeenCalledWith({ expectedUserId: "u1", newEmail: NEW, code: "123456" })
    const done = screen.getByTestId("change-email-done")
    expect(done).toHaveTextContent(`次からは ${NEW} でログインしてください`)
    expect(done).toHaveTextContent("別の新しいアカウントになります")
    expect(screen.getByText(/メールアドレスを変えました/)).toHaveFocus()
    expect(h.refresh).toHaveBeenCalledTimes(1)
    await click("change-email-back")
    expect(h.push).toHaveBeenCalledWith("/settings")
  })

  it("形式の違うアドレスは送らずに、入力に戻す", async () => {
    render(<Harness />)
    await send("new@")
    expect(h.start).not.toHaveBeenCalled()
    expect(errorText()).toHaveTextContent("メールアドレスの形式が正しくありません")
    expect(errorText()).toHaveAttribute("role", "alert")
    expect(screen.getByTestId("change-email-input")).toHaveFocus()
    expect(screen.getByTestId("change-email-input")).toHaveAttribute("aria-describedby", errorText().id)
  })

  it("続けて押しても、送信も変更も 1 回だけ", async () => {
    let finishStart: (value: unknown) => void = () => {}
    h.start.mockImplementation(() => new Promise((resolve) => (finishStart = resolve)))
    render(<Harness />)
    type("change-email-input", NEW)
    const form = screen.getByTestId("change-email-input").closest("form")!
    await act(async () => {
      fireEvent.submit(form)
      fireEvent.submit(form)
    })
    expect(h.start).toHaveBeenCalledTimes(1)
    await act(async () => finishStart({ success: true }))

    let finishConfirm: (value: unknown) => void = () => {}
    h.confirm.mockImplementation(() => new Promise((resolve) => (finishConfirm = resolve)))
    type("change-email-code", "123456")
    const codeForm = screen.getByTestId("change-email-code").closest("form")!
    await act(async () => {
      fireEvent.submit(codeForm)
      fireEvent.submit(codeForm)
    })
    expect(h.confirm).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("change-email-edit")).toBeDisabled()
    await act(async () => finishConfirm({ success: true }))
    expect(screen.getByTestId("change-email-done")).toBeInTheDocument()
  })

  it("オフラインでは、どちらの場面でも送れない", async () => {
    h.isOffline = true
    const view = render(<Harness />)
    type("change-email-input", NEW)
    expect(screen.getByTestId("change-email-send")).toBeDisabled()
    expect(screen.getByTestId("online-only-hint")).toHaveTextContent("オンラインのときに使えます")
    fireEvent.submit(screen.getByTestId("change-email-input").closest("form")!)
    expect(h.start).not.toHaveBeenCalled()

    h.isOffline = false
    view.rerender(<Harness />)
    await click("change-email-send")
    type("change-email-code", "123456")
    h.isOffline = true
    view.rerender(<Harness />)
    expect(screen.getByTestId("change-email-confirm")).toBeDisabled()
    expect(screen.getByTestId("change-email-resend")).toBeDisabled()
    fireEvent.submit(screen.getByTestId("change-email-code").closest("form")!)
    expect(h.confirm).not.toHaveBeenCalled()
  })

  it("入れたアドレスとコードを、URL と端末の保存領域に残さない", async () => {
    await openCodeStep()
    await enter("987654")
    const stored = [localStorage, sessionStorage].map((area) => JSON.stringify({ ...area })).join()
    expect(`${window.location.href}${stored}`).not.toMatch(/new@example\.com|987654/)
  })
})

describe("本人の確かめ直し", () => {
  beforeEach(() => h.start.mockRejectedValueOnce(serverError(SESSION_NOT_FRESH, "FORBIDDEN")))

  // Scenario: 前のアドレスを使えなくてもパスキーで確かめて変えられる
  it("パスキーがあれば、その場で確かめてから送る", async () => {
    const prf = { credentialId: "c1", output: new Uint8Array(32) }
    h.signInWithPasskey.mockResolvedValue({ error: null, userId: "u1", prf })
    await openCodeStep()
    expect(screen.queryByTestId("change-email-reauth")).toBeNull()
    await clickLabel("パスキーで確認")
    expect(h.addPendingPrf).toHaveBeenCalledWith(prf)
    expect(h.start).toHaveBeenCalledTimes(2)
    await enter()
    expect(screen.getByTestId("change-email-done")).toBeInTheDocument()
  })

  // Scenario: パスキーを使えなければログインし直すよう案内する
  it.each([
    ["パスキーがない", () => h.listPasskeys.mockResolvedValue({ data: [], error: null })],
    ["端末が対応していない", () => (h.supportsWebAuthn = false)],
    ["機能が無効", () => (h.isPasskeyEnabled = false)],
  ])("%s ときは、ログインし直すよう案内し、この画面に戻るログインを開く", async (_label, arrange) => {
    arrange()
    const assign = vi.fn()
    const original = window.location
    Object.defineProperty(window, "location", { configurable: true, value: { ...original, assign } })
    await openCodeStep()
    expect(screen.getByTestId("change-email-reauth")).toHaveTextContent("安全のため、もう一度ログインしてください")
    await clickLabel("ログインし直す")
    expect(assign).toHaveBeenCalledWith("/login?reauth=1&callbackUrl=%2Fsettings%2Fchange-email")
    Object.defineProperty(window, "location", { configurable: true, value: original })
  })

  it("パスキーの一覧を読めなければ、パスキーを試せるようにする", async () => {
    h.listPasskeys.mockRejectedValue(networkError())
    await openCodeStep()
    expect(screen.getByRole("button", { name: "パスキーで確認" })).toBeInTheDocument()
  })

  it.each([
    ["取り消した", () => h.signInWithPasskey.mockResolvedValue({ error: { code: "AUTH_CANCELLED" }, userId: null, prf: null })],
    ["例外になった", () => h.signInWithPasskey.mockRejectedValue(networkError())],
  ])("パスキーの確かめを%sら、送らずに案内し、送り直せばやり直せる", async (_label, arrange) => {
    arrange()
    await openCodeStep()
    await clickLabel("パスキーで確認")
    expect(h.start).toHaveBeenCalledTimes(1)
    expect(errorText()).toHaveTextContent("パスキーで確かめられませんでした")
    expect(screen.getByTestId("change-email-reauth")).toBeInTheDocument()
    await click("change-email-send")
    expect(screen.getByTestId("change-email-code")).toBeInTheDocument()
    expect(screen.queryByTestId("change-email-reauth")).toBeNull()
  })

  it("パスキーで確かめても断られたら、繰り返さずにログインし直すよう案内する", async () => {
    h.start.mockRejectedValueOnce(serverError(SESSION_NOT_FRESH, "FORBIDDEN"))
    await openCodeStep()
    await clickLabel("パスキーで確認")
    expect(screen.getByTestId("change-email-reauth")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "パスキーで確認" })).toBeNull()
  })

  it("パスキーで確かめる間に画面を離れたら、コードを送らない", async () => {
    let finish: (value: unknown) => void = () => {}
    h.signInWithPasskey.mockImplementation(() => new Promise((resolve) => (finish = resolve)))
    const view = await openCodeStep()
    await clickLabel("パスキーで確認")
    view.unmount()
    await act(async () => finish({ error: null, userId: "u1", prf: null }))
    expect(h.start).toHaveBeenCalledTimes(1)
  })
})

describe("コードを送るのに失敗したとき", () => {
  it.each([
    ["今と同じアドレス", serverError(EMAIL_CHANGE_ERRORS.same, "BAD_REQUEST"), "今と同じアドレスです"],
    ["間隔が短い", serverError(EMAIL_CHANGE_ERRORS.tooSoon, "TOO_MANY_REQUESTS"), "1 分たっていません"],
    ["1 日の上限", serverError("リクエストが多すぎます", "TOO_MANY_REQUESTS"), "回数の上限に達しました"],
    ["通信の失敗", networkError(), "通信できませんでした"],
    ["知らないエラー（中身は出さない）", serverError("relation users", "INTERNAL_SERVER_ERROR"), /^できませんでした。もう一度お試しください$/],
  ])("%s", async (_label, cause, text) => {
    h.start.mockRejectedValue(cause)
    await openCodeStep()
    expect(errorText()).toHaveTextContent(text)
    expect(screen.getByTestId("change-email-input")).toHaveValue(NEW)
  })

  it("応答が届かず、同じアドレスに送り直して間隔で断られたら、届いているコードを入れられる", async () => {
    h.start
      .mockRejectedValueOnce(networkError())
      .mockRejectedValueOnce(serverError(EMAIL_CHANGE_ERRORS.tooSoon, "TOO_MANY_REQUESTS"))
    await openCodeStep()
    await click("change-email-send")
    expect(screen.getByTestId("change-email-code")).toBeInTheDocument()
    expect(screen.queryByTestId("change-email-error")).toBeNull()
  })

  it("アドレスを直して間隔で断られたら、送ったことにしない。元のアドレスに戻せば、前のコードを入れられる", async () => {
    await openCodeStep()
    await click("change-email-edit")
    expect(screen.getByTestId("change-email-input")).toHaveFocus()
    h.start.mockRejectedValue(serverError(EMAIL_CHANGE_ERRORS.tooSoon, "TOO_MANY_REQUESTS"))
    await send("other@example.com")
    expect(screen.queryByTestId("change-email-code")).toBeNull()
    expect(errorText()).toHaveTextContent("1 分たっていません")
    await send(NEW)
    expect(screen.getByTestId("change-email-sent")).toHaveTextContent(NEW)
  })

  it("前のコードから 1 分たたないうちに、別のアドレスへの通信に失敗しても、そのアドレスに送ったことにしない", async () => {
    await openCodeStep()
    await click("change-email-edit")
    h.start.mockRejectedValueOnce(networkError())
    await send("other@example.com")
    h.start.mockRejectedValueOnce(serverError(EMAIL_CHANGE_ERRORS.tooSoon, "TOO_MANY_REQUESTS"))
    await click("change-email-send")
    expect(screen.queryByTestId("change-email-code")).toBeNull()
    expect(errorText()).toHaveTextContent("1 分たっていません")
  })

  it("確かめ直してセッションが替わったら、前のセッションのコードの入力には進まない", async () => {
    await openCodeStep()
    await click("change-email-edit")
    h.start
      .mockRejectedValueOnce(serverError(SESSION_NOT_FRESH, "FORBIDDEN"))
      .mockRejectedValueOnce(serverError(EMAIL_CHANGE_ERRORS.tooSoon, "TOO_MANY_REQUESTS"))
    await click("change-email-send")
    await clickLabel("パスキーで確認")
    expect(screen.queryByTestId("change-email-code")).toBeNull()
    expect(errorText()).toHaveTextContent("1 分たっていません")
  })

  it("別の利用者に替わっていたら、送らずにセッションを取り直す", async () => {
    h.start.mockRejectedValue(serverError(SESSION_USER_CHANGED, "UNAUTHORIZED"))
    await openCodeStep()
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId("change-email-code")).toBeNull()
  })
})

describe("再送信", () => {
  it("60 秒たつまで押せない。アプリを離れてタイマーが止まっていても、戻れば時刻で数える", async () => {
    vi.useFakeTimers()
    await openCodeStep()
    const resend = screen.getByTestId("change-email-resend")
    expect(resend).toBeDisabled()
    expect(resend).toHaveTextContent("再送信（60秒後に有効）")
    await act(async () => vi.advanceTimersByTimeAsync(1000))
    expect(resend).toHaveTextContent("再送信（59秒後に有効）")
    // タイマーを動かさずに、時刻だけを進める
    vi.setSystemTime(Date.now() + RESEND_COOLDOWN_MS)
    await act(async () => vi.advanceTimersByTimeAsync(1000))
    expect(resend).toBeEnabled()

    type("change-email-code", "111")
    await click("change-email-resend")
    expect(h.start).toHaveBeenCalledTimes(2)
    expect(h.start).toHaveBeenLastCalledWith({ expectedUserId: "u1", newEmail: NEW })
    expect(screen.getByTestId("change-email-code")).toHaveValue("")
    expect(resend).toBeDisabled()
  })
})

describe("コードを入れて断られたとき", () => {
  it("まちがったコードなら、入力を空にして入れ直せる", async () => {
    h.confirm.mockRejectedValueOnce(serverError(EMAIL_CHANGE_ERRORS.invalidCode, "BAD_REQUEST"))
    await openCodeStep()
    await enter("000000")
    expect(errorText()).toHaveTextContent("コードが正しくありません")
    expect(screen.getByTestId("change-email-code")).toHaveValue("")
    expect(screen.getByTestId("change-email-code")).toHaveFocus()
    await enter()
    expect(screen.getByTestId("change-email-done")).toBeInTheDocument()
  })

  it("使えないコードなら、送り直しを案内する", async () => {
    h.confirm.mockRejectedValue(serverError(EMAIL_CHANGE_ERRORS.expired, "PRECONDITION_FAILED"))
    await openCodeStep()
    await enter()
    expect(errorText()).toHaveTextContent("コードを送り直してください")
    expect(screen.queryByTestId("change-email-done")).toBeNull()
  })

  it("別のアカウントで使われていたら、アドレスの入力に戻し、すぐ別のアドレスに送れる", async () => {
    h.confirm.mockRejectedValueOnce(serverError(EMAIL_CHANGE_ERRORS.inUse, "CONFLICT"))
    await openCodeStep()
    await enter()
    expect(errorText()).toHaveTextContent("このアドレスは、別のアカウントで使われています")
    expect(screen.getByTestId("change-email-input")).toHaveFocus()
    expect(screen.getByTestId("change-email-input")).toHaveAttribute("aria-invalid", "true")
    // 次の送信の応答が届かなくても、送り直せば、届いたコードを入れられる
    h.start.mockRejectedValueOnce(networkError())
    await send("other@example.com")
    expect(screen.getByTestId("change-email-input")).not.toHaveAttribute("aria-invalid")
    h.start.mockRejectedValueOnce(serverError(EMAIL_CHANGE_ERRORS.tooSoon, "TOO_MANY_REQUESTS"))
    await click("change-email-send")
    expect(screen.getByTestId("change-email-sent")).toHaveTextContent("other@example.com")
    expect(screen.queryByTestId("change-email-error")).toBeNull()
  })
})

describe("変わったのに応答が届かないとき", () => {
  // Scenario: 応答が届かなくても変わっていれば完了になる
  it("セッションを取り直し、新しいアドレスになっていれば完了を出す", async () => {
    h.confirm.mockImplementation(async () => {
      h.serverEmail = NEW
      throw networkError()
    })
    await openCodeStep()
    await enter()
    expect(screen.getByTestId("change-email-done")).toHaveTextContent(NEW)
    expect(screen.queryByTestId("change-email-error")).toBeNull()
  })

  it("取り直しても前のアドレスなら、変わったとは言わない", async () => {
    h.confirm.mockRejectedValue(networkError())
    await openCodeStep()
    await enter()
    expect(screen.queryByTestId("change-email-done")).toBeNull()
    expect(errorText()).toHaveTextContent("変わったかを確かめられませんでした")
    expect(screen.getByTestId("change-email-code")).toHaveValue("123456")
  })

  it("取り直しも届かず、もう一度押して使えないコードと断られても、変わっていれば完了になる", async () => {
    h.confirm.mockImplementationOnce(async () => {
      h.serverEmail = NEW
      throw networkError()
    })
    h.refresh.mockImplementationOnce(async () => {})
    await openCodeStep()
    await enter()
    expect(screen.queryByTestId("change-email-done")).toBeNull()
    h.confirm.mockRejectedValueOnce(serverError(EMAIL_CHANGE_ERRORS.expired, "PRECONDITION_FAILED"))
    await click("change-email-confirm")
    expect(screen.getByTestId("change-email-done")).toHaveTextContent(NEW)
  })

  it("アドレスの入力に戻って同じアドレスを送り、今と同じと断られても、変わっていれば完了になる", async () => {
    h.confirm.mockImplementationOnce(async () => {
      h.serverEmail = NEW
      throw networkError()
    })
    h.refresh.mockImplementationOnce(async () => {})
    await openCodeStep()
    await enter()
    await click("change-email-edit")
    h.start.mockRejectedValueOnce(serverError(EMAIL_CHANGE_ERRORS.same, "BAD_REQUEST"))
    await click("change-email-send")
    expect(screen.getByTestId("change-email-done")).toHaveTextContent(NEW)
  })

  it("後からセッションが新しくなっても、完了になる", async () => {
    h.confirm.mockRejectedValue(networkError())
    await openCodeStep()
    await enter()
    await act(async () => h.showEmail(NEW))
    expect(screen.getByTestId("change-email-done")).toBeInTheDocument()
  })

  it("画面を離れた後に変わっても、セッションを取り直す", async () => {
    let finish: (value: unknown) => void = () => {}
    h.confirm.mockImplementation(() => new Promise((resolve) => (finish = resolve)))
    const view = await openCodeStep()
    await enter()
    view.unmount()
    await act(async () => finish({ success: true }))
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })
})
