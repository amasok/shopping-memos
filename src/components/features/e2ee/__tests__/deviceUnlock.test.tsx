import "fake-indexeddb/auto"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { deleteUserDb } from "@/lib/db/userDb"
import { openWithPasskey } from "@/modules/e2ee/application/client/keyOperations"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { deviceKeyStore } from "@/modules/e2ee/infrastructure/deviceKeyStore"
import { click, confirmRecoveryKey, openByRecoveryKey, PASSKEY_A, polyfillDialog, prfOf, server, serverError, USER } from "./fakeE2ee"

/** 端末に残す鍵の決め方・24 時間の期限・設定画面の表示（#299 の 3.1） */
const state = vi.hoisted(() => ({
  auth: {} as Record<string, unknown>,
  pathname: "/",
  passkeys: [] as { id: string; name: string; credentialID: string }[],
  evaluatePrf: vi.fn(),
  keySetReadable: true,
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => state.auth }))
vi.mock("@/contexts/DataMergeContext", () => ({ useDataMerge: () => ({ isMergeCompleted: true, error: null }) }))
vi.mock("next/navigation", () => ({ usePathname: () => state.pathname, useRouter: () => ({ replace: vi.fn() }) }))
vi.mock("@/hooks/useOnlineOnly", () => ({ useOnlineOnly: () => ({ disabled: false, hint: null }) }))
vi.mock("@/infrastructure/auth/client", () => ({
  authClient: { useListPasskeys: () => ({ data: state.passkeys }) },
}))
vi.mock("@/lib/featureFlags", () => ({ isPasskeyEnabled: () => true }))
vi.mock("@/lib/auth/webauthnSupport", () => ({ supportsWebAuthn: () => true }))
vi.mock("@/modules/e2ee/infrastructure/webauthnPrf", () => ({ evaluatePrf: state.evaluatePrf }))
vi.mock("../useE2eeApi", async (importOriginal) => {
  const fake = await import("./fakeE2ee")
  return {
    ...(await importOriginal<typeof import("../useE2eeApi")>()),
    useE2eeApi: () => fake.server.api,
    useKeySet: (userId: string | null) => fake.useFakeKeySet(state.keySetReadable ? userId : null),
  }
})

import { EncryptionSection } from "@/components/features/settings/EncryptionSection"
import { EncryptionGate } from "../EncryptionGate"

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const START = new Date("2026-12-22T10:00:00Z").getTime()
const RANGE =
  "最後に使ってから 24 時間が過ぎた後にアプリで開かれたときと、ログアウトした端末は守れます。端末のディスクを写し取られたときや、開発者向けの道具からは守れません"
const NOT_ENCRYPTED = "この端末では、端末の中のデータは暗号化されません"

const signIn = () => {
  state.auth = { user: { id: USER, name: "太郎" }, status: "authenticated", sessionCreatedAt: new Date(START) }
}
const openVault = () => keyVault.getSnapshot().open
const startEncryption = () => server.patch({ encryptionStartedAt: new Date(START) })

async function renderApp() {
  await act(async () => {
    render(
      <>
        <EncryptionGate />
        <EncryptionSection />
      </>
    )
  })
}

/** アプリを閉じて、ms 後に開き直す */
async function reopenAfter(ms: number) {
  cleanup()
  vi.setSystemTime(Date.now() + ms)
  await renderApp()
}

/** パスキーのログインで返った値で開く */
async function openByLogin() {
  await server.prepare([prfOf(PASSKEY_A, 1)])
  keyVault.addPendingPrf(prfOf(PASSKEY_A, 1))
  await renderApp()
  // 端末への保存が終わると、PRF の値を捨てる。DB に鍵が見えただけで進むと、保存の後の確かめの前に
  // 画面を閉じることになり、ログアウトとみなされて、置いた鍵が消える（#386）
  await waitFor(() => expect(keyVault.getSnapshot().pendingPrfs).toHaveLength(0))
  expect(await deviceKeyStore.read(USER)).not.toBeNull()
}

/** 開いた鍵の保存が終わり、解除の画面が閉じるまで待つ（DB に見えただけで画面を閉じてはいけないのは、openByLogin と同じ） */
async function waitUntilOpened() {
  await waitFor(() => expect(screen.queryByTestId("key-unlock")).toBeNull())
  expect(openVault()).not.toBeNull()
}

beforeAll(polyfillDialog)
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: START })
  server.reset()
  localStorage.clear()
  sessionStorage.clear()
  state.pathname = "/"
  state.passkeys = []
  state.keySetReadable = true
  state.evaluatePrf.mockReset()
  signIn()
})
afterEach(async () => {
  cleanup()
  keyVault.clear()
  await deleteUserDb(USER)
  vi.useRealTimers()
})

describe("24 時間の期限（パスキーで開いた端末）", () => {
  it("最後に使ってから 24 時間を過ぎると解除を求め、閉じるボタンも出さない（暗号化が始まった後）", async () => {
    await openByLogin()
    startEncryption()
    await reopenAfter(24 * HOUR + MINUTE)
    expect(await screen.findByTestId("key-unlock")).toBeInTheDocument()
    expect(screen.queryByTestId("key-dialog-close")).toBeNull()
    expect(screen.getByTestId("unlock-to-settings")).toHaveAttribute("href", "/settings")
    expect(openVault()).toBeNull()
    expect(await deviceKeyStore.read(USER)).toBeNull()

    state.evaluatePrf.mockResolvedValue({ status: "ok", prf: prfOf(PASSKEY_A, 1) })
    await click("unlock-passkey")
    await waitFor(() => expect(screen.queryByTestId("key-unlock")).toBeNull())
    expect(openVault()?.method).toBe("prf")
  })

  it("24 時間以内に使えば期限が延びる（23 時間後に使い、さらに 23 時間後に開く）", async () => {
    await openByLogin()
    startEncryption()
    await reopenAfter(23 * HOUR)
    await waitFor(() => expect(openVault()).not.toBeNull())
    await act(async () => void fireEvent.pointerDown(document.body))
    // 使った時刻は、鍵が開いた後に端末の DB に書く。書く前に時計を進めて開き直すと、期限切れとみなされる
    await waitFor(async () => expect((await deviceKeyStore.read(USER))?.lastUsedAt).toBe(Date.now()))
    await reopenAfter(23 * HOUR)
    await waitFor(() => expect(openVault()).not.toBeNull())
    expect(screen.queryByTestId("key-unlock")).toBeNull()
  })

  it("開いたままの画面が 24 時間後に前に出たときも、解除を求める", async () => {
    await openByLogin()
    startEncryption()
    vi.setSystemTime(Date.now() + 24 * HOUR + MINUTE)
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")))
    expect(await screen.findByTestId("key-unlock")).toBeInTheDocument()
  })

  it("鍵の組があれば、暗号化が始まる前でも、期限が切れたら解除を求める", async () => {
    await openByLogin()
    await reopenAfter(24 * HOUR + MINUTE)
    expect(await screen.findByTestId("key-unlock")).toBeInTheDocument()
    expect(screen.queryByTestId("key-dialog-close")).toBeNull()
  })

  it("暗号化が始まった後も、設定画面は覆わない", async () => {
    await openByLogin()
    startEncryption()
    state.pathname = "/settings"
    await reopenAfter(24 * HOUR + MINUTE)
    expect(await screen.findByTestId("encryption-unlock")).toBeInTheDocument()
    expect(screen.queryByTestId("key-unlock")).toBeNull()
  })

  it("オフラインで期限が切れても、端末に置いた包みの写しとパスキーで開ける", async () => {
    await openByLogin()
    startEncryption()
    await waitFor(async () => expect((await deviceKeyStore.readKeySet(USER))?.encryptionStarted).toBe(true))
    state.keySetReadable = false
    state.auth = { user: { id: USER, name: "太郎" }, status: "offline", sessionCreatedAt: null }
    await reopenAfter(24 * HOUR + MINUTE)
    state.evaluatePrf.mockResolvedValue({ status: "ok", prf: prfOf(PASSKEY_A, 1) })
    await click("unlock-passkey")
    await waitFor(() => expect(openVault()?.method).toBe("prf"))
    await waitFor(() => expect(screen.queryByTestId("key-unlock")).toBeNull())
  })
})

/** 設定画面から開く解除の画面（こちらは「やめる」で閉じられる） */
async function openFromSettings() {
  state.pathname = "/settings"
  await renderApp()
  // 端末に残った前のデータの片づけを確かめ終わるまで、設定画面のボタンは押せない
  await waitFor(() => expect(screen.getByTestId("encryption-unlock")).toBeEnabled())
  await click("encryption-unlock")
  await screen.findByTestId("recovery-key-input")
}

describe("復旧キーで開いた直後にパスキーの包みを送れないとき", () => {
  it("送っている間に画面を閉じていたら、失敗しても鍵をメモリに残さない", async () => {
    const key = await server.prepare()
    const derived = vi.spyOn(Uint8Array.prototype, "fill")
    keyVault.addPendingPrf(prfOf(PASSKEY_A, 3))
    await openFromSettings()
    state.passkeys = [{ id: "p1", name: "iPhone", credentialID: PASSKEY_A }]
    let fail!: () => void
    server.api.addWrap.mockImplementationOnce(
      () => new Promise<never>((_resolve, reject) => (fail = () => reject(new TypeError("Failed to fetch"))))
    )
    await openByRecoveryKey(key)
    await waitFor(() => expect(server.api.addWrap).toHaveBeenCalled())
    await click("key-dialog-close")
    derived.mockClear()
    await act(async () => fail())
    // PRF の値と、アカウントの鍵の両方を 0 で消す
    await waitFor(() => expect(derived.mock.calls.filter(([value]) => value === 0)).toHaveLength(2))
    derived.mockRestore()
    expect(openVault()).toBeNull()
    expect(await deviceKeyStore.read(USER)).toBeNull()
  })

  it("押し直して追加できたら、できたと伝える", async () => {
    state.passkeys = [{ id: "p1", name: "iPhone", credentialID: PASSKEY_A }]
    const key = await server.prepare()
    state.pathname = "/settings"
    await renderApp()
    keyVault.addPendingPrf(prfOf(PASSKEY_A, 3))
    // 端末に残った前のデータの片づけを確かめ終わるまで、設定画面のボタンは押せない
    await waitFor(() => expect(screen.getByTestId("encryption-add-passkey")).toBeEnabled())
    await click("encryption-add-passkey")
    server.api.addWrap.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    await openByRecoveryKey(key)
    expect(await screen.findByTestId("e2ee-error")).toHaveTextContent("通信できませんでした")
    state.evaluatePrf.mockResolvedValue({ status: "ok", prf: prfOf(PASSKEY_A, 3) })
    await click("unlock-offer-passkey")
    expect(await screen.findByTestId("encryption-notice")).toHaveTextContent("このパスキーでも鍵を開けるようになりました")
  })

  it("古い包みの削除だけ成功していても、押し直すと追加できて鍵が開く", async () => {
    state.passkeys = [{ id: "p1", name: "iPhone", credentialID: PASSKEY_A }]
    const key = await server.prepare([prfOf(PASSKEY_A, 1)])
    keyVault.addPendingPrf(prfOf(PASSKEY_A, 2))
    // 削除は 1 度だけ成功し、2 度目からは「ない」と断られる（サーバーと同じ）
    const remove = server.api.deleteWrap.getMockImplementation()!
    server.api.deleteWrap.mockImplementation(async (input) => {
      if (!server.keySet?.wraps.some((w) => w.id === input.wrapId)) throw serverError("E2EE_WRAP_NOT_FOUND", "NOT_FOUND")
      return remove(input)
    })
    server.api.addWrap.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    await renderApp()
    await screen.findByTestId("recovery-key-input")
    await openByRecoveryKey(key)
    await screen.findByTestId("unlock-offer")
    state.evaluatePrf.mockResolvedValue({ status: "ok", prf: prfOf(PASSKEY_A, 2) })
    await click("unlock-offer-passkey")
    await waitFor(() => expect(openVault()?.method).toBe("prf"))
  })
})

describe("端末の決め方", () => {
  it("PRF のない端末は期限なしで開いたままで、暗号化されないことが出る", async () => {
    state.passkeys = [{ id: "p1", name: "iPhone", credentialID: PASSKEY_A }]
    const key = await server.prepare()
    await renderApp()
    await screen.findByTestId("recovery-key-input")
    await openByRecoveryKey(key)
    state.evaluatePrf.mockResolvedValue({ status: "unsupported" })
    await click("unlock-offer-passkey")
    expect(screen.getByTestId("e2ee-error")).toHaveTextContent("暗号化の鍵を開くのには使えません")
    expect(openVault()).toBeNull()
    await click("unlock-offer-skip")
    await waitUntilOpened()
    expect((await deviceKeyStore.read(USER))?.method).toBe("persistent")

    startEncryption()
    await reopenAfter(48 * HOUR)
    expect(await screen.findByText(NOT_ENCRYPTED)).toBeInTheDocument()
    expect(screen.queryByTestId("key-unlock")).toBeNull()
  })

  it("復旧キーで開いた後にパスキーで確かめると、包みができて 24 時間の期限が付く", async () => {
    state.passkeys = [{ id: "p1", name: "iPhone", credentialID: PASSKEY_A }]
    const key = await server.prepare()
    await renderApp()
    await screen.findByTestId("recovery-key-input")
    await openByRecoveryKey(key)
    state.evaluatePrf.mockResolvedValue({ status: "ok", prf: prfOf(PASSKEY_A, 3) })
    await click("unlock-offer-passkey")
    await waitFor(() => expect(openVault()?.method).toBe("prf"))
    expect(await openWithPasskey(USER, server.keySet!, prfOf(PASSKEY_A, 3))).not.toBeNull()
    expect((await deviceKeyStore.read(USER))?.accountKey).toBeUndefined()
  })

  it("パスキーの確かめの間に画面を閉じたら、包みを作らず、鍵も開かない", async () => {
    state.passkeys = [{ id: "p1", name: "iPhone", credentialID: PASSKEY_A }]
    const key = await server.prepare()
    await openFromSettings()
    await openByRecoveryKey(key)
    let answer!: (value: unknown) => void
    state.evaluatePrf.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    await click("unlock-offer-passkey")
    await click("key-dialog-close")
    await act(async () => answer({ status: "ok", prf: prfOf(PASSKEY_A, 3) }))
    expect(server.api.addWrap).not.toHaveBeenCalled()
    expect(openVault()).toBeNull()
  })

  it("包みを送っている間に画面を閉じたら、鍵を開かない", async () => {
    state.passkeys = [{ id: "p1", name: "iPhone", credentialID: PASSKEY_A }]
    const key = await server.prepare()
    await openFromSettings()
    await openByRecoveryKey(key)
    state.evaluatePrf.mockResolvedValue({ status: "ok", prf: prfOf(PASSKEY_A, 3) })
    let sent!: () => void
    server.api.addWrap.mockImplementationOnce(() => new Promise<never>((resolve) => (sent = () => resolve(undefined as never))))
    await click("unlock-offer-passkey")
    await waitFor(() => expect(server.api.addWrap).toHaveBeenCalled())
    await click("key-dialog-close")
    await act(async () => sent())
    expect(openVault()).toBeNull()
    expect(await deviceKeyStore.read(USER)).toBeNull()
  })

  it.each([
    ["パスキーの包みあり", true, "prf"],
    ["復旧キーだけ", false, "persistent"],
  ])("鍵の準備（%s）の後、読み込み直しても開いている", async (_label, withPasskey, method) => {
    if (withPasskey) {
      state.passkeys = [{ id: "p1", name: "iPhone", credentialID: PASSKEY_A }]
      keyVault.addPendingPrf(prfOf(PASSKEY_A, 1))
    }
    await renderApp()
    await click("key-setup-start")
    await confirmRecoveryKey()
    await screen.findByTestId("key-setup-done")
    await reopenAfter(MINUTE)
    await waitFor(() => expect(openVault()?.method).toBe(method))
  })
})

describe("設定画面", () => {
  it("設定画面に端末の暗号化で守れる範囲が出る", async () => {
    await openByLogin()
    expect(await screen.findByTestId("encryption-device-protection")).toHaveTextContent(RANGE)
    expect(screen.queryByTestId("encryption-protect")).toBeNull()
  })

  async function openPersistent() {
    const key = await server.prepare()
    await renderApp()
    await screen.findByTestId("recovery-key-input")
    await openByRecoveryKey(key)
    await waitUntilOpened()
    expect((await deviceKeyStore.read(USER))?.accountKey).toBeDefined()
    state.passkeys = [{ id: "p1", name: "iPhone", credentialID: PASSKEY_A }]
    await reopenAfter(MINUTE)
    // 端末に残った前のデータの片づけを確かめ終わるまで、設定画面のボタンは押せない
    await waitFor(() => expect(screen.getByTestId("encryption-protect")).toBeEnabled())
  }

  it("「パスキーで守る」と、パスキーの包みを作り、端末に置いたアカウントの鍵を消す", async () => {
    await openPersistent()
    state.evaluatePrf.mockResolvedValue({ status: "ok", prf: prfOf(PASSKEY_A, 5) })
    await click("encryption-protect")
    expect(await screen.findByTestId("encryption-notice")).toHaveTextContent("パスキーで守るようにしました")
    expect(screen.getByTestId("encryption-device-protection")).toHaveTextContent(RANGE)
    expect(await deviceKeyStore.read(USER)).toMatchObject({ method: "prf" })
    expect((await deviceKeyStore.read(USER))?.accountKey).toBeUndefined()
    expect(await openWithPasskey(USER, server.keySet!, prfOf(PASSKEY_A, 5))).not.toBeNull()
  })

  it("包みを送れなければ、期限なしのまま変えない", async () => {
    await openPersistent()
    state.evaluatePrf.mockResolvedValue({ status: "ok", prf: prfOf(PASSKEY_A, 5) })
    server.api.addWrap.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    await click("encryption-protect")
    expect(await screen.findByTestId("encryption-notice")).toHaveTextContent("できませんでした")
    expect((await deviceKeyStore.read(USER))?.accountKey).toBeDefined()
    expect(openVault()?.method).toBe("persistent")
  })

  it("パスキーで開けない端末では、復旧キーを打たずに、置いた鍵で復旧キーを作り直せる", async () => {
    await openPersistent()
    await click("encryption-recreate-recovery")
    await click("unlock-stored")
    await confirmRecoveryKey()
    await screen.findByTestId("recreate-done")
    expect(openVault()?.method).toBe("persistent")
  })
})
