import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { openWithPasskey } from "@/modules/e2ee/application/client/keyOperations"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import {
  click,
  confirmRecoveryKey,
  openByRecoveryKey,
  PASSKEY_A,
  PASSKEY_B,
  polyfillDialog,
  prfOf,
  server,
  type,
  USER,
} from "./fakeE2ee"

/** ログインの後の鍵の準備と解除（#299 の 2.2・2.3） */
const state = vi.hoisted(() => ({
  auth: {} as Record<string, unknown>,
  merge: { isMergeCompleted: true, error: null } as Record<string, unknown>,
  pathname: "/",
  evaluatePrf: vi.fn(),
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => state.auth }))
vi.mock("@/contexts/DataMergeContext", () => ({ useDataMerge: () => state.merge }))
vi.mock("next/navigation", () => ({ usePathname: () => state.pathname, useRouter: () => ({ replace: vi.fn() }) }))
vi.mock("@/infrastructure/auth/client", () => ({ authClient: { useListPasskeys: () => ({ data: [] }) } }))
vi.mock("@/components/features/account/AccountDeletionBanner", () => ({ AccountDeletionBanner: () => <p>退会の知らせ</p> }))
vi.mock("@/lib/featureFlags", () => ({ isPasskeyEnabled: () => true }))
vi.mock("@/lib/auth/webauthnSupport", () => ({ supportsWebAuthn: () => true }))
vi.mock("@/modules/e2ee/infrastructure/webauthnPrf", () => ({ evaluatePrf: state.evaluatePrf }))
vi.mock("../useE2eeApi", async (importOriginal) => {
  const fake = await import("./fakeE2ee")
  return {
    ...(await importOriginal<typeof import("../useE2eeApi")>()),
    useE2eeApi: () => fake.server.api,
    useKeySet: fake.useFakeKeySet,
  }
})

import { EncryptionGate } from "../EncryptionGate"

const signIn = (createdAt = new Date()) => {
  state.auth = { user: { id: USER, name: "太郎", email: "t@example.com" }, status: "authenticated", sessionCreatedAt: createdAt }
}
const isOpen = () => keyVault.getSnapshot().open?.userId === USER

async function renderGate(canStart = true) {
  let view!: ReturnType<typeof render>
  await act(async () => {
    view = render(<EncryptionGate canStart={canStart} />)
  })
  return view
}

beforeAll(polyfillDialog)
beforeEach(() => {
  server.reset()
  localStorage.clear()
  sessionStorage.clear()
  state.pathname = "/"
  state.merge = { isMergeCompleted: true, error: null }
  state.evaluatePrf.mockReset()
  signIn()
})
afterEach(() => {
  cleanup()
  keyVault.clear()
})

describe("鍵のない利用者", () => {
  it("鍵の準備を終えるまでログイン中のデータを使えない（閉じられず、途中でやめても最初に戻る）", async () => {
    await renderGate()
    expect(screen.queryByTestId("key-dialog-close")).toBeNull()
    fireEvent(screen.getByTestId("key-setup"), new Event("cancel", { cancelable: true }))
    expect(screen.getByTestId("key-setup")).toHaveAttribute("open")
    expect(screen.getByTestId("setup-to-settings")).toHaveAttribute("href", "/settings")

    await click("key-setup-start")
    await click("key-dialog-close")
    await click("key-setup-leave")
    expect(screen.getByTestId("key-setup-intro")).toBeInTheDocument()

    await click("key-setup-start")
    await confirmRecoveryKey()
    await click("key-setup-done-close")
    expect(screen.queryByTestId("key-setup")).toBeNull()
    expect(screen.queryByTestId("key-unlock")).toBeNull()
    expect(isOpen()).toBe(true)
    // グループの鍵を受け取るための公開鍵も、何も聞かずに登録する（#300）
    await waitFor(() => expect(server.identity).not.toBeNull())
  })

  it.each([
    "/settings",
    "/settings/delete-account",
    "/settings/change-email",
  ])("%s では出さない（ログアウト・退会・アドレスの変更ができるように）", async (path) => {
    state.pathname = path
    await renderGate()
    expect(screen.queryByTestId("key-setup")).toBeNull()
  })

  it.each([
    ["ゲスト", () => (state.auth = { user: null, status: "unauthenticated", sessionCreatedAt: null })],
    ["ゲストのデータの取り込み中", () => (state.merge = { isMergeCompleted: false, error: null })],
    ["ログイン画面", () => (state.pathname = "/login")],
    ["説明の文書", () => (state.pathname = "/privacy")],
  ])("%s では出さない", async (_label, arrange) => {
    arrange()
    await renderGate()
    expect(screen.queryByTestId("key-setup")).toBeNull()
  })

  it("パスキーの登録の勧めが片づくまで待つ", async () => {
    const view = await renderGate(false)
    expect(screen.queryByTestId("key-setup")).toBeNull()
    await act(async () => view.rerender(<EncryptionGate canStart />))
    expect(screen.getByTestId("key-setup")).toBeInTheDocument()
  })
})

describe("鍵が開いた後の案内（children）", () => {
  it("鍵を開くまでは出さず、開いてほかに出すものがなくなってから出す", async () => {
    await server.prepare([prfOf(PASSKEY_A, 1)])
    state.evaluatePrf.mockResolvedValue({ status: "ok", prf: prfOf(PASSKEY_A, 1) })
    await act(async () => {
      render(<EncryptionGate>案内</EncryptionGate>)
    })
    expect(screen.getByTestId("key-unlock")).toBeInTheDocument()
    expect(screen.queryByText("案内")).toBeNull()
    await click("unlock-passkey")
    await waitFor(() => expect(screen.getByText("案内")).toBeInTheDocument())
  })
})

describe("鍵のある利用者", () => {
  it("PRF が返るパスキーでログインすると鍵が開く（パスキーはもう求めない）", async () => {
    await server.prepare([prfOf(PASSKEY_A, 1)])
    keyVault.addPendingPrf(prfOf(PASSKEY_A, 1))
    await renderGate()
    await waitFor(() => expect(isOpen()).toBe(true))
    expect(state.evaluatePrf).not.toHaveBeenCalled()
    expect(screen.queryByTestId("key-unlock")).toBeNull()
    expect(keyVault.getSnapshot().pendingPrfs).toEqual([])
  })

  it("メールのコードでログインした後にパスキーで開ける", async () => {
    await server.prepare([prfOf(PASSKEY_A, 1)])
    state.evaluatePrf.mockResolvedValue({ status: "ok", prf: prfOf(PASSKEY_A, 1) })
    await renderGate()
    await click("unlock-passkey")
    await waitFor(() => expect(isOpen()).toBe(true))
    expect(state.evaluatePrf).toHaveBeenCalledWith([PASSKEY_A])
    expect(server.api.addWrap).not.toHaveBeenCalled()
    expect(screen.queryByTestId("key-unlock")).toBeNull()
  })

  // Scenario: 鍵をなくした人も取り消せる（#360）
  it("鍵を開けない人にも、画面を覆う鍵の画面の中に退会の知らせを出す", async () => {
    await server.prepare()
    await renderGate()
    const notice = within(screen.getByTestId("key-unlock")).getByText("退会の知らせ")
    // <dialog> は開くと最初のボタンか入力に焦点を移すので、鍵を開く操作より後ろに置く
    const open = screen.getByRole("button", { name: "復旧キーで開く" })
    expect(open.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("PRF が返らないパスキーでは復旧キーを求める", async () => {
    const key = await server.prepare()
    await renderGate()
    expect(isOpen()).toBe(false)
    expect(screen.getByRole("button", { name: "復旧キーで開く" })).toBeInTheDocument()
    await openByRecoveryKey(key.toLowerCase())
    await waitFor(() => expect(isOpen()).toBe(true))
  })

  it("登録で PRF が返らなくても認証で返れば包みを作る", async () => {
    const key = await server.prepare()
    // ログイン（認証）では値が返った
    keyVault.addPendingPrf(prfOf(PASSKEY_B, 7))
    await renderGate()
    await screen.findByText(/次からこのパスキーでも開けるようになります/)
    await openByRecoveryKey(key)
    await waitFor(() => expect(isOpen()).toBe(true))
    expect(server.api.addWrap).toHaveBeenCalledTimes(1)
    expect(await openWithPasskey(USER, server.keySet!, prfOf(PASSKEY_B, 7))).not.toBeNull()
    expect(JSON.stringify(server.api.addWrap.mock.calls)).not.toContain(key)
  })

  it("PRF が返っても包みが解けなければ復旧キーへ進み、開いた後に包みを作り直す", async () => {
    const key = await server.prepare([prfOf(PASSKEY_A, 1)])
    keyVault.addPendingPrf(prfOf(PASSKEY_A, 2))
    await renderGate()
    expect(await screen.findByTestId("e2ee-error")).toHaveTextContent("このパスキーでは開けません")
    await openByRecoveryKey(key)
    await waitFor(() => expect(isOpen()).toBe(true))
    expect(server.keySet?.wraps.filter((w) => w.kind === "passkey")).toHaveLength(1)
    expect(await openWithPasskey(USER, server.keySet!, prfOf(PASSKEY_A, 2))).not.toBeNull()
  })

  it("「パスキーで開く」で値が違っても、復旧キーへ進んで包みを作り直す", async () => {
    const key = await server.prepare([prfOf(PASSKEY_A, 1)])
    state.evaluatePrf.mockResolvedValue({ status: "ok", prf: prfOf(PASSKEY_A, 2) })
    await renderGate()
    await click("unlock-passkey")
    expect(await screen.findByTestId("e2ee-error")).toHaveTextContent("このパスキーでは開けません")
    await openByRecoveryKey(key)
    await waitFor(() => expect(isOpen()).toBe(true))
    expect(await openWithPasskey(USER, server.keySet!, prfOf(PASSKEY_A, 2))).not.toBeNull()
  })

  it("打ち間違えた復旧キーと、ほかの復旧キーでは開かない", async () => {
    await server.prepare()
    await renderGate()
    await openByRecoveryKey("ABCD")
    expect(screen.getByTestId("e2ee-error")).toHaveTextContent("復旧キーが正しくありません")
    const other = await server.prepare()
    await server.prepare()
    await openByRecoveryKey(other)
    expect(await screen.findByText(/この復旧キーでは開けません/)).toBeInTheDocument()
    expect(isOpen()).toBe(false)
  })

  it("解除の画面は、ログインから時間がたっていても出て、閉じられない。設定画面では出ない", async () => {
    await server.prepare()
    signIn(new Date(Date.now() - 24 * 60 * 60 * 1000))
    const view = await renderGate()
    expect(screen.getByTestId("key-unlock")).toBeInTheDocument()
    expect(screen.queryByTestId("key-dialog-close")).toBeNull()
    state.pathname = "/settings"
    await act(async () => view.rerender(<EncryptionGate />))
    expect(screen.queryByTestId("key-unlock")).toBeNull()
  })

  it("ゲストのデータの取り込みが鍵を待っているときも、解除の画面を出す", async () => {
    await server.prepare()
    state.merge = { isMergeCompleted: false, isWaitingForKey: true, error: null }
    await renderGate()
    expect(screen.getByTestId("key-unlock")).toBeInTheDocument()
  })

  it("ほかの端末で鍵を作り直して世代が変わったら、新しい鍵の組で解除できる", async () => {
    await server.prepare()
    await renderGate()
    type("recovery-key-input", "ABCD")
    const newKey = await server.prepare([], 2)
    await waitFor(() => expect(screen.getByTestId("recovery-key-input")).toHaveValue(""))
    await openByRecoveryKey(newKey)
    await waitFor(() => expect(keyVault.getSnapshot().open).toMatchObject({ userId: USER, generation: 2 }))
    expect(screen.queryByTestId("key-unlock")).toBeNull()
  })

  it("開けなかったときは鍵の組を読み直す（作り直されたことに気づけるように）", async () => {
    await server.prepare()
    await renderGate()
    const other = await server.prepare()
    await server.prepare()
    server.api.getKeySet.mockClear()
    await openByRecoveryKey(other)
    await screen.findByText(/この復旧キーでは開けません/)
    expect(server.api.getKeySet).toHaveBeenCalledTimes(1)
  })

  it("鍵が消された（作り直しの後の）組になったら、鍵の準備に替わる", async () => {
    await server.prepare()
    await renderGate()
    await act(async () => server.patch({ generation: 2, ready: false, wraps: [] }))
    expect(screen.queryByTestId("key-unlock")).toBeNull()
    expect(screen.getByTestId("key-setup")).toBeInTheDocument()
  })

  it("ログアウトすると、メモリの鍵を捨てる", async () => {
    await server.prepare([prfOf(PASSKEY_A, 1)])
    keyVault.addPendingPrf(prfOf(PASSKEY_A, 1))
    const view = await renderGate()
    await waitFor(() => expect(isOpen()).toBe(true))
    state.auth = { user: null, status: "unauthenticated", sessionCreatedAt: null }
    await act(async () => view.rerender(<EncryptionGate />))
    expect(keyVault.getSnapshot().open).toBeNull()
  })
})
