import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest"
import { render, screen, act, fireEvent } from "@testing-library/react"
import { setDeviceTimeZone } from "@/test/timeZone"

/**
 * 設定画面のパスキーの欄（#61 A5 4.2。design の D6）
 */
type ApiResult = { data?: unknown; error?: { code?: string; message?: string } | null }

const state = vi.hoisted(() => ({
  enabled: true,
  webauthn: true,
  list: {
    data: [] as { id: string; name: string | null; createdAt: string | Date }[] | null,
    isPending: false,
    error: null as unknown,
  },
  addPasskey: vi.fn<(opts: { name: string }) => Promise<ApiResult>>(),
  deletePasskey: vi.fn<(opts: { id: string }) => Promise<ApiResult>>(),
  signInPasskey: vi.fn<() => Promise<ApiResult>>(),
}))

// オフラインのときの無効化（#62 O9 の D6）。判定は useConnectivity.test.ts で確かめる
const onlineOnly = vi.hoisted(() => ({ disabled: false }))
vi.mock("@/hooks/useOnlineOnly", () => ({
  useOnlineOnly: () => ({ disabled: onlineOnly.disabled, hint: onlineOnly.disabled ? "オンラインのときに使えます" : null }),
}))
vi.mock("@/lib/featureFlags", () => ({ isPasskeyEnabled: () => state.enabled }))
vi.mock("@/lib/auth/webauthnSupport", () => ({ supportsWebAuthn: () => state.webauthn }))
vi.mock("@/infrastructure/auth/client", () => ({
  authClient: {
    useListPasskeys: () => state.list,
    passkey: { addPasskey: state.addPasskey, deletePasskey: state.deletePasskey },
    signIn: { passkey: state.signInPasskey },
  },
}))

import { PasskeySection } from "../PasskeySection"

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1"

let assign: ReturnType<typeof vi.fn>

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
  state.enabled = true
  state.webauthn = true
  state.list = { data: [], isPending: false, error: null }
  state.addPasskey.mockReset().mockResolvedValue({ data: {}, error: null })
  state.deletePasskey.mockReset().mockResolvedValue({ data: { status: true }, error: null })
  state.signInPasskey.mockReset().mockResolvedValue({ data: {}, error: null })
  assign = vi.fn()
  Object.defineProperty(window, "location", { configurable: true, value: { ...window.location, assign } })
  Object.defineProperty(navigator, "userAgent", { configurable: true, value: IPHONE_UA })
})

const NOT_FRESH = { data: null, error: { code: "SESSION_NOT_FRESH", message: "Session is not fresh" } }
const TWO = [
  { id: "p1", name: "iPhone", createdAt: "2026-12-01T03:00:00.000Z" },
  { id: "p2", name: "Mac", createdAt: new Date("2026-12-05T03:00:00.000Z") },
]

async function click(element: HTMLElement) {
  await act(async () => {
    fireEvent.click(element)
  })
}

describe("設定画面のパスキーの欄", () => {
  it("設定画面に自分のパスキーの一覧（名前と登録日）が出る", () => {
    state.list.data = TWO
    render(<PasskeySection />)
    const items = screen.getAllByTestId("passkey-item")
    expect(items).toHaveLength(2)
    expect(items[0]).toHaveTextContent("iPhone")
    expect(items[0]).toHaveTextContent("2026/12/01")
    expect(items[1]).toHaveTextContent("Mac")
    expect(items[1]).toHaveTextContent("2026/12/05")
  })

  it("登録日は、端末の時刻帯によらず日本時間の日付で出す", () => {
    setDeviceTimeZone()
    state.list.data = [
      { id: "p1", name: "iPhone", createdAt: "2026-12-01T14:59:59.000Z" },
      { id: "p2", name: "Mac", createdAt: new Date("2026-12-01T15:00:00.000Z") },
    ]
    render(<PasskeySection />)
    const [before, after] = screen.getAllByTestId("passkey-item")
    expect(before).toHaveTextContent("2026/12/01")
    expect(after).toHaveTextContent("2026/12/02")
  })

  it("名前は HTML として解釈しない", () => {
    state.list.data = [{ id: "p1", name: "<img src=x onerror=alert(1)>", createdAt: "2026-12-01T03:00:00.000Z" }]
    const { container } = render(<PasskeySection />)
    expect(container.querySelector("img")).toBeNull()
    expect(screen.getByTestId("passkey-item")).toHaveTextContent("<img src=x onerror=alert(1)>")
  })

  it("パスキーがなければ空の案内と「パスキーを追加」が出る", () => {
    render(<PasskeySection />)
    expect(screen.getByText("パスキーはまだ登録されていません")).toBeInTheDocument()
    expect(screen.getByTestId("add-passkey-button")).toHaveTextContent("パスキーを追加")
  })

  it("パスキーに対応していない端末では追加のボタンが出ない（一覧と削除は出る）", () => {
    state.webauthn = false
    state.list.data = TWO
    render(<PasskeySection />)
    expect(screen.getByText("この端末はパスキーに対応していません")).toBeInTheDocument()
    expect(screen.queryByTestId("add-passkey-button")).toBeNull()
    expect(screen.getAllByTestId("delete-passkey-button")).toHaveLength(2)
  })

  it("無効なときは画面にパスキーの UI が出ない", () => {
    state.enabled = false
    state.list.data = TWO
    const { container } = render(<PasskeySection />)
    expect(container).toBeEmptyDOMElement()
  })

  it("追加の名前は端末の種類から付く（iPhone）", async () => {
    render(<PasskeySection />)
    await click(screen.getByTestId("add-passkey-button"))
    expect(state.addPasskey).toHaveBeenCalledWith(expect.objectContaining({ name: "iPhone" }))
    expect(screen.getByRole("status")).toHaveTextContent("パスキーを登録しました")
  })

  it.each([
    ["ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED", "この端末のパスキーはもう登録されています"],
    ["PASSKEY_LIMIT", "パスキーの登録の上限に達しました。しばらく時間をおいてください"],
    ["PASSKEY_CHANGE_LIMIT", "パスキーの登録の上限に達しました。しばらく時間をおいてください"],
    ["ERROR_CEREMONY_ABORTED", "パスキーの登録を中止しました"],
    ["ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY", "パスキーの登録を中止しました"],
  ])("追加の失敗（%s）を知らせる", async (code, message) => {
    state.addPasskey.mockResolvedValue({ data: null, error: { code } })
    render(<PasskeySection />)
    await click(screen.getByTestId("add-passkey-button"))
    expect(screen.getByRole("alert")).toHaveTextContent(message)
  })

  it("削除の前に確認し、「削除する」を押すまで消えない", async () => {
    state.list.data = TWO
    render(<PasskeySection />)
    await click(screen.getAllByTestId("delete-passkey-button")[0])
    expect(screen.getByText(/このパスキーを削除しますか？/)).toBeInTheDocument()
    expect(state.deletePasskey).not.toHaveBeenCalled()
    await click(screen.getByRole("button", { name: "キャンセル" }))
    expect(state.deletePasskey).not.toHaveBeenCalled()

    await click(screen.getAllByTestId("delete-passkey-button")[0])
    await click(screen.getByRole("button", { name: "削除する" }))
    expect(state.deletePasskey).toHaveBeenCalledWith({ id: "p1" })
  })

  describe("ログインから 10 分を過ぎたとき", () => {
    it("パスキーのないユーザーは、パスキーでの確認を求めずにログインし直すよう案内する", async () => {
      state.addPasskey.mockResolvedValue(NOT_FRESH)
      render(<PasskeySection />)
      await click(screen.getByTestId("add-passkey-button"))
      expect(screen.queryByText("安全のため、パスキーで本人の確認をしてください")).toBeNull()
      expect(screen.getByTestId("passkey-reauth")).toHaveTextContent("安全のため、もう一度ログインしてください")
      expect(state.signInPasskey).not.toHaveBeenCalled()
    })

    it("ログインし直すと設定画面に戻る（再ログインのモードで、戻り先は設定画面）", async () => {
      state.addPasskey.mockResolvedValue(NOT_FRESH)
      render(<PasskeySection />)
      await click(screen.getByTestId("add-passkey-button"))
      await click(screen.getByRole("button", { name: "ログインし直す" }))
      expect(assign).toHaveBeenCalledWith("/login?reauth=1&callbackUrl=%2Fsettings")
    })

    it("10 分を過ぎたセッションでも本人のパスキーで確かめればパスキーを追加できる", async () => {
      state.list.data = TWO
      state.addPasskey.mockResolvedValueOnce(NOT_FRESH).mockResolvedValueOnce({ data: {}, error: null })
      render(<PasskeySection />)
      await click(screen.getByTestId("add-passkey-button"))
      expect(screen.getByText("安全のため、パスキーで本人の確認をしてください")).toBeInTheDocument()
      expect(state.signInPasskey).not.toHaveBeenCalled()

      await click(screen.getByRole("button", { name: "パスキーで確認" }))
      expect(state.signInPasskey).toHaveBeenCalledTimes(1)
      expect(state.addPasskey).toHaveBeenCalledTimes(2)
      expect(assign).not.toHaveBeenCalled()
      expect(screen.getByRole("status")).toHaveTextContent("パスキーを登録しました")
    })

    it("10 分を過ぎたセッションでも本人のパスキーで確かめればパスキーを削除できる", async () => {
      state.list.data = TWO
      state.deletePasskey.mockResolvedValueOnce(NOT_FRESH).mockResolvedValueOnce({ data: { status: true }, error: null })
      render(<PasskeySection />)
      await click(screen.getAllByTestId("delete-passkey-button")[1])
      await click(screen.getByRole("button", { name: "削除する" }))
      await click(screen.getByRole("button", { name: "パスキーで確認" }))
      expect(state.signInPasskey).toHaveBeenCalledTimes(1)
      expect(state.deletePasskey).toHaveBeenNthCalledWith(2, { id: "p2" })
      expect(assign).not.toHaveBeenCalled()
      expect(screen.queryByTestId("passkey-reauth")).toBeNull()
    })

    it("パスキーでの確認を取り消すとメールのコードで確かめ直すよう案内する", async () => {
      state.list.data = TWO
      state.addPasskey.mockResolvedValue(NOT_FRESH)
      state.signInPasskey.mockResolvedValue({ data: null, error: { code: "AUTH_CANCELLED" } })
      render(<PasskeySection />)
      await click(screen.getByTestId("add-passkey-button"))
      await click(screen.getByRole("button", { name: "パスキーで確認" }))
      expect(state.addPasskey).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId("passkey-reauth")).toHaveTextContent("安全のため、もう一度ログインしてください")
    })

    it("別のユーザーのパスキーで応答されたら（PASSKEY_USER_MISMATCH）、追加せずに案内する", async () => {
      state.list.data = TWO
      state.addPasskey.mockResolvedValue(NOT_FRESH)
      state.signInPasskey.mockResolvedValue({ data: null, error: { code: "PASSKEY_USER_MISMATCH" } })
      render(<PasskeySection />)
      await click(screen.getByTestId("add-passkey-button"))
      await click(screen.getByRole("button", { name: "パスキーで確認" }))
      expect(state.addPasskey).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId("passkey-reauth")).toBeInTheDocument()
    })

    it("確かめた後も 10 分を過ぎていると返ったら、繰り返さずに案内する", async () => {
      state.list.data = TWO
      state.addPasskey.mockResolvedValue(NOT_FRESH)
      render(<PasskeySection />)
      await click(screen.getByTestId("add-passkey-button"))
      await click(screen.getByRole("button", { name: "パスキーで確認" }))
      expect(state.signInPasskey).toHaveBeenCalledTimes(1)
      expect(state.addPasskey).toHaveBeenCalledTimes(2)
      expect(screen.queryByText("安全のため、パスキーで本人の確認をしてください")).toBeNull()
      expect(screen.getByTestId("passkey-reauth")).toBeInTheDocument()
    })

    it("確認のダイアログでキャンセルしたら何もしない", async () => {
      state.list.data = TWO
      state.addPasskey.mockResolvedValue(NOT_FRESH)
      render(<PasskeySection />)
      await click(screen.getByTestId("add-passkey-button"))
      await click(screen.getByRole("button", { name: "キャンセル" }))
      expect(state.signInPasskey).not.toHaveBeenCalled()
      expect(screen.queryByTestId("passkey-reauth")).toBeNull()
    })

    it("パスキーに対応していない端末ではメールのコードで確かめ直す", async () => {
      state.webauthn = false
      state.list.data = TWO
      state.deletePasskey.mockResolvedValue(NOT_FRESH)
      render(<PasskeySection />)
      await click(screen.getAllByTestId("delete-passkey-button")[0])
      await click(screen.getByRole("button", { name: "削除する" }))
      expect(screen.queryByText("安全のため、パスキーで本人の確認をしてください")).toBeNull()
      expect(screen.getByTestId("passkey-reauth")).toHaveTextContent("安全のため、もう一度ログインしてください")
    })
  })

  it("削除に失敗したら知らせる", async () => {
    state.list.data = TWO
    state.deletePasskey.mockResolvedValue({ data: null, error: { code: "PASSKEY_NOT_FOUND" } })
    render(<PasskeySection />)
    await click(screen.getAllByTestId("delete-passkey-button")[0])
    await click(screen.getByRole("button", { name: "削除する" }))
    expect(screen.getByRole("alert")).toHaveTextContent("パスキーを削除できませんでした")
  })
})

describe("オフラインのときのパスキーの操作（#62 O9 の D6）", () => {
  afterEach(() => {
    onlineOnly.disabled = false
  })

  it("オフラインではパスキーの追加と削除が押せず、オンラインのときに使えますが出る", () => {
    onlineOnly.disabled = true
    state.list.data = TWO
    render(<PasskeySection />)
    const hint = screen.getByTestId("online-only-hint")
    expect(hint).toHaveTextContent("オンラインのときに使えます")
    const add = screen.getByTestId("add-passkey-button")
    expect(add).toBeDisabled()
    expect(add).toHaveAttribute("aria-describedby", hint.id)
    for (const button of screen.getAllByTestId("delete-passkey-button")) expect(button).toBeDisabled()
  })

  it("オンラインなら押せて、添え書きは出ない", () => {
    state.list.data = TWO
    render(<PasskeySection />)
    expect(screen.getByTestId("add-passkey-button")).not.toBeDisabled()
    expect(screen.queryByTestId("online-only-hint")).toBeNull()
  })
})
