import "fake-indexeddb/auto"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { deleteUserDb } from "@/lib/db/userDb"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { deviceKeyStore } from "@/modules/e2ee/infrastructure/deviceKeyStore"
import { click, openByRecoveryKey, PASSKEY_A, polyfillDialog, prfOf, server, USER } from "./fakeE2ee"

/** 解除の画面と「パスキーで守る」の連打・失敗・オフライン（#299 の 3.1） */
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

import { deviceKeys } from "@/modules/e2ee/infrastructure/deviceKeys"
import { flushPromises } from "@/test/settle"

const START = new Date("2026-12-22T10:00:00Z")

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

/** 暗号化が始まった利用者が、鍵の閉じた端末で開く */
async function renderLocked(): Promise<string> {
  const key = await server.prepare([prfOf(PASSKEY_A, 1)])
  server.patch({ encryptionStartedAt: START })
  await renderApp()
  await screen.findByTestId("key-unlock")
  return key
}

beforeAll(polyfillDialog)
beforeEach(() => {
  server.reset()
  localStorage.clear()
  sessionStorage.clear()
  state.pathname = "/"
  state.passkeys = []
  state.keySetReadable = true
  state.evaluatePrf.mockReset()
  state.auth = { user: { id: USER, name: "太郎" }, status: "authenticated", sessionCreatedAt: START }
})
afterEach(async () => {
  cleanup()
  keyVault.clear()
  await deleteUserDb(USER)
})

describe("閉じられない解除の画面", () => {
  it("Esc（cancel）でも閉じず、「あとで」も出ない", async () => {
    await renderLocked()
    fireEvent(screen.getByTestId("key-unlock"), new Event("cancel", { cancelable: true }))
    expect(screen.getByTestId("key-unlock")).toHaveAttribute("open")
    expect(screen.queryByTestId("key-dialog-close")).toBeNull()
  })

  it("「パスキーで開く」を連打しても、確かめは 1 回", async () => {
    await renderLocked()
    let answer!: (value: unknown) => void
    state.evaluatePrf.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    await click("unlock-passkey")
    await click("unlock-passkey")
    expect(state.evaluatePrf).toHaveBeenCalledTimes(1)
    await act(async () => answer({ status: "cancelled" }))
    expect(screen.getByTestId("unlock-passkey")).not.toBeDisabled()
  })

  it("パスキーの確かめが例外になっても、知らせを出して押し直せる", async () => {
    await renderLocked()
    state.evaluatePrf.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    await click("unlock-passkey")
    expect(screen.getByTestId("e2ee-error")).toHaveTextContent("通信できませんでした")
    state.evaluatePrf.mockResolvedValue({ status: "ok", prf: prfOf(PASSKEY_A, 1) })
    await click("unlock-passkey")
    await waitFor(() => expect(screen.queryByTestId("key-unlock")).toBeNull())
  })

  it("確かめの途中でログアウトしたら、開かず、端末にも置かない", async () => {
    await renderLocked()
    let answer!: (value: unknown) => void
    state.evaluatePrf.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    await click("unlock-passkey")
    cleanup()
    const hold = vi.spyOn(deviceKeys, "hold")
    await act(async () => answer({ status: "ok", prf: prfOf(PASSKEY_A, 1) }))
    // 解けた鍵を持とうとする処理が終わるまで待つ
    await waitFor(() => expect(hold).toHaveBeenCalledTimes(1))
    await hold.mock.results[0].value
    hold.mockRestore()
    expect(keyVault.getSnapshot().open).toBeNull()
    expect(await deviceKeyStore.read(USER)).toBeNull()
  })

  it("オフラインで包みの写しがなければ、解けない画面で覆わない", async () => {
    await server.prepare([prfOf(PASSKEY_A, 1)])
    server.patch({ encryptionStartedAt: START })
    state.keySetReadable = false
    state.auth = { user: { id: USER, name: "太郎" }, status: "offline", sessionCreatedAt: null }
    const readKeySet = vi.spyOn(deviceKeys, "readKeySet")
    await renderApp()
    // 端末の写しを読み終え、出す画面が決まるまで待つ
    await waitFor(() => expect(readKeySet).toHaveBeenCalledWith(USER))
    expect(await readKeySet.mock.results[0].value).toBeNull()
    await act(flushPromises)
    readKeySet.mockRestore()
    expect(screen.queryByTestId("key-unlock")).toBeNull()
  })
})

describe("「パスキーで守る」の失敗", () => {
  async function openPersistent() {
    const key = await server.prepare()
    await renderApp()
    await screen.findByTestId("recovery-key-input")
    await openByRecoveryKey(key)
    // 鍵の保存が終わって画面が閉じるまで待つ。DB に見えただけで閉じると、ログアウトとみなされて、置いた鍵が消える（#386）
    await waitFor(() => expect(screen.queryByTestId("key-unlock")).toBeNull())
    expect((await deviceKeyStore.read(USER))?.method).toBe("persistent")
    cleanup()
    keyVault.clear()
    state.passkeys = [{ id: "p1", name: "iPhone", credentialID: PASSKEY_A }]
    await renderApp()
    // 端末に残った前のデータの片づけを確かめ終わるまで、設定画面のボタンは押せない
    await waitFor(() => expect(screen.getByTestId("encryption-protect")).toBeEnabled())
  }

  it("連打しても確かめは 1 回で、取り消すと期限なしのまま押し直せる", async () => {
    await openPersistent()
    let answer!: (value: unknown) => void
    state.evaluatePrf.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    await click("encryption-protect")
    await click("encryption-protect")
    expect(state.evaluatePrf).toHaveBeenCalledTimes(1)
    await act(async () => answer({ status: "cancelled" }))
    expect(screen.getByTestId("encryption-notice")).toHaveTextContent("中止しました")
    expect(screen.getByTestId("encryption-protect")).not.toBeDisabled()
    expect((await deviceKeyStore.read(USER))?.accountKey).toBeDefined()
  })

  it("確かめが例外になっても、知らせを出して押し直せる", async () => {
    await openPersistent()
    state.evaluatePrf.mockRejectedValue(new Error("x"))
    await click("encryption-protect")
    expect(await screen.findByTestId("encryption-notice")).toHaveTextContent("できませんでした")
    expect(screen.getByTestId("encryption-protect")).not.toBeDisabled()
  })
})
