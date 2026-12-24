import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import {
  click,
  openByRecoveryKey,
  PASSKEY_A,
  polyfillDialog,
  prfOf,
  server,
  USER,
} from "@/components/features/e2ee/__tests__/fakeE2ee"
import { prepareIdentity } from "@/modules/e2ee/application/client/identityRegistration"
import { openWithPasskey } from "@/modules/e2ee/application/client/keyOperations"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"

/** グループの詳細で、公開鍵の登録を 1 回だけ求める（#300 の 2.1） */
const state = vi.hoisted(() => ({ evaluatePrf: vi.fn() }))
vi.mock("@/infrastructure/auth/client", () => ({ authClient: { useListPasskeys: () => ({ data: [] }) } }))
vi.mock("@/lib/featureFlags", () => ({ isPasskeyEnabled: () => true }))
vi.mock("@/lib/auth/webauthnSupport", () => ({ supportsWebAuthn: () => true }))
vi.mock("@/modules/e2ee/infrastructure/webauthnPrf", () => ({ evaluatePrf: state.evaluatePrf }))
vi.mock("@/components/features/e2ee/useE2eeApi", async (importOriginal) => {
  const fake = await import("@/components/features/e2ee/__tests__/fakeE2ee")
  return {
    ...(await importOriginal<typeof import("@/components/features/e2ee/useE2eeApi")>()),
    useE2eeApi: () => fake.server.api,
    useKeySet: fake.useFakeKeySet,
  }
})

import { GroupEncryptionSetup } from "../GroupEncryptionSetup"

const GROUP = "0b8f1c1e-0000-4000-8000-000000000001"

/** 前からパスキーで開いたままの端末にする（アカウントの鍵は残っていない） */
async function openDevice() {
  const opened = (await openWithPasskey(USER, server.keySet!, prfOf(PASSKEY_A, 1)))!
  keyVault.setOpen(
    { userId: USER, generation: opened.generation, method: "prf", dataKey: opened.dataKey, lastUsedAt: Date.now() },
    keyVault.epoch(USER)
  )
  return opened
}

const groupState = (over: Record<string, unknown>) =>
  server.api.groupKeys.getState.mockResolvedValue({
    state: "plain",
    currentKeyId: null,
    rotationNeeded: false,
    startAllowed: true,
    chain: [],
    members: [],
    ...over,
  } as never)

async function renderSetup() {
  await act(async () => {
    render(<GroupEncryptionSetup groupId={GROUP} userId={USER} />)
  })
}

let recoveryKey: string

beforeAll(polyfillDialog)
beforeEach(async () => {
  server.reset()
  localStorage.clear()
  recoveryKey = await server.prepare([prfOf(PASSKEY_A, 1)])
  state.evaluatePrf.mockReset().mockImplementation(async () => ({ status: "ok", prf: prfOf(PASSKEY_A, 1) }))
  groupState({})
})
afterEach(() => {
  cleanup()
  keyVault.clear()
})

describe("GroupEncryptionSetup", () => {
  it("鍵を開いたままの端末では準備を 1 回求める", async () => {
    await openDevice()
    await renderSetup()
    expect(await screen.findByText("グループの暗号化の準備をする")).toBeInTheDocument()

    await click("group-encryption-prepare")
    await click("unlock-passkey")
    await waitFor(() => expect(server.identity).not.toBeNull())
    await waitFor(() => expect(screen.queryByTestId("group-encryption-setup")).toBeNull())
    expect(server.api.groupKeys.registerIdentity).toHaveBeenCalledTimes(1)

    // もう一度開いても、もう求めない
    cleanup()
    server.api.groupKeys.getState.mockClear()
    await renderSetup()
    await waitFor(() => expect(server.api.groupKeys.getState).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId("group-encryption-setup")).toBeNull()
  })

  it("パスキーで開けないときは復旧キーで準備できる", async () => {
    state.evaluatePrf.mockResolvedValue({ status: "unsupported" })
    await openDevice()
    await renderSetup()
    await click("group-encryption-prepare")
    await click("unlock-passkey")
    await openByRecoveryKey(recoveryKey)
    await waitFor(() => expect(server.identity).not.toBeNull())
  })

  it("登録できなければ知らせて、もう一度試せる", async () => {
    await openDevice()
    await renderSetup()
    server.api.groupKeys.registerIdentity.mockRejectedValueOnce(new Error("network"))
    await click("group-encryption-prepare")
    await click("unlock-passkey")
    expect(await screen.findByRole("alert")).toHaveTextContent("通信できませんでした")
    await click("group-encryption-prepare")
    await click("unlock-passkey")
    await waitFor(() => expect(server.identity).not.toBeNull())
  })

  it("登録が済んでいれば出さない", async () => {
    const opened = await openDevice()
    await prepareIdentity(server.api.groupKeys, USER, opened)
    await renderSetup()
    await waitFor(() => expect(server.api.groupKeys.listMyWraps).toHaveBeenCalledTimes(2))
    expect(screen.queryByTestId("group-encryption-setup")).toBeNull()
  })

  it("暗号化を始められない平文のグループでは出さず、登録も調べない", async () => {
    groupState({ startAllowed: false })
    await openDevice()
    await renderSetup()
    await waitFor(() => expect(server.api.groupKeys.getState).toHaveBeenCalled())
    expect(server.api.groupKeys.listMyWraps).not.toHaveBeenCalled()
    expect(screen.queryByTestId("group-encryption-setup")).toBeNull()
  })

  it("新しく始められなくても、暗号化の済んだグループでは出す", async () => {
    groupState({ state: "encrypted", startAllowed: false })
    await openDevice()
    await renderSetup()
    expect(await screen.findByTestId("group-encryption-prepare")).toBeInTheDocument()
  })

  it("招待されて参加する前なら、グループの状態を尋ねずに求め、済んだら知らせる", async () => {
    const onPrepared = vi.fn()
    await openDevice()
    await act(async () => {
      render(<GroupEncryptionSetup userId={USER} onPrepared={onPrepared} />)
    })
    await click("group-encryption-prepare")
    expect(onPrepared).not.toHaveBeenCalled()
    await click("unlock-passkey")
    await waitFor(() => expect(onPrepared).toHaveBeenCalledTimes(1))
    expect(server.api.groupKeys.getState).not.toHaveBeenCalled()
  })

  it("鍵が閉じている間は何も調べない（解除の画面が先に出る）", async () => {
    await renderSetup()
    expect(server.api.groupKeys.getState).not.toHaveBeenCalled()
  })
})
