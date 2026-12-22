import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import { openWithPasskey } from "@/modules/e2ee/application/client/keyOperations"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { click, openByRecoveryKey, PASSKEY_A, PASSKEY_B, polyfillDialog, prfOf, server, USER } from "./fakeE2ee"

/** ログインの後の鍵の準備と解除（#299 の 2.2・2.3） */
const state = vi.hoisted(() => ({
  auth: {} as Record<string, unknown>,
  merge: { isMergeCompleted: true, error: null as unknown },
  pathname: "/",
  evaluatePrf: vi.fn(),
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => state.auth }))
vi.mock("@/contexts/DataMergeContext", () => ({ useDataMerge: () => state.merge }))
vi.mock("next/navigation", () => ({ usePathname: () => state.pathname, useRouter: () => ({ replace: vi.fn() }) }))
vi.mock("@/infrastructure/auth/client", () => ({ authClient: { useListPasskeys: () => ({ data: [] }) } }))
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
  it("ログインの後に鍵の準備を出す。「あとで」にすると、この起動では出さない", async () => {
    const { unmount } = await renderGate()
    expect(screen.getByTestId("key-setup")).toBeInTheDocument()
    await click("key-dialog-close")
    expect(screen.queryByTestId("key-setup")).toBeNull()
    unmount()
    await renderGate()
    expect(screen.queryByTestId("key-setup")).toBeNull()
    // 次の起動（sessionStorage が空）ではまた出る
    cleanup()
    sessionStorage.clear()
    await renderGate()
    expect(screen.getByTestId("key-setup")).toBeInTheDocument()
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

  it("「あとで」にしたら、同じログインの間は出さない。ログインから 10 分を過ぎていても出さない", async () => {
    await server.prepare()
    const { unmount } = await renderGate()
    await click("key-dialog-close")
    unmount()
    await renderGate()
    expect(screen.queryByTestId("key-unlock")).toBeNull()
    cleanup()
    signIn(new Date(Date.now() - 11 * 60 * 1000))
    await renderGate()
    expect(screen.queryByTestId("key-unlock")).toBeNull()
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
