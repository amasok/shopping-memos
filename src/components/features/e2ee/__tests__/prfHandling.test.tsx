import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import { openWithPasskey } from "@/modules/e2ee/application/client/keyOperations"
import { keyVault, PENDING_PRF_TTL_MS } from "@/modules/e2ee/application/client/keyVault"
import { click, openByRecoveryKey, PASSKEY_A, PASSKEY_B, polyfillDialog, prfOf, server, USER } from "./fakeE2ee"

/** PRF の値を使っている途中で捨てたときの再発防止（#299 の 2.2） */
const state = vi.hoisted(() => ({ passkeys: [] as { id: string; name: string; credentialID: string }[] }))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: { id: "11111111-1111-4111-8111-111111111111", name: "太郎" }, status: "authenticated" }),
}))
vi.mock("@/hooks/useOnlineOnly", () => ({ useOnlineOnly: () => ({ disabled: false, hint: null }) }))
vi.mock("@/infrastructure/auth/client", () => ({
  authClient: { useListPasskeys: () => ({ data: state.passkeys }) },
}))
vi.mock("@/lib/featureFlags", () => ({ isPasskeyEnabled: () => true }))
vi.mock("@/lib/auth/webauthnSupport", () => ({ supportsWebAuthn: () => true }))
vi.mock("@/modules/e2ee/infrastructure/webauthnPrf", () => ({ evaluatePrf: vi.fn() }))
vi.mock("@/components/features/e2ee/useE2eeApi", async (importOriginal) => {
  const fake = await import("./fakeE2ee")
  return {
    ...(await importOriginal<typeof import("../useE2eeApi")>()),
    useE2eeApi: () => fake.server.api,
    useKeySet: fake.useFakeKeySet,
  }
})

import { EncryptionSection } from "@/components/features/settings/EncryptionSection"

beforeAll(polyfillDialog)
beforeEach(() => {
  server.reset()
  state.passkeys = []
})
afterEach(() => {
  cleanup()
  keyVault.clear()
  vi.useRealTimers()
})

describe("PRF の値を使っている途中で捨てる", () => {
  it("包みを作っている途中で「やめる」を押しても、0 で消した値の包みを送らない", async () => {
    const text = await server.prepare()
    keyVault.addPendingPrf(prfOf(PASSKEY_A, 1))
    keyVault.addPendingPrf(prfOf(PASSKEY_B, 2))
    const add = server.api.addWrap.getMockImplementation()!
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    server.api.addWrap.mockImplementationOnce(async (input) => {
      await held
      return add(input)
    })
    await act(async () => void render(<EncryptionSection />))
    await click("encryption-unlock")
    await act(async () => openByRecoveryKey(text))
    await waitFor(() => expect(server.api.addWrap).toHaveBeenCalledTimes(1))
    await click("key-dialog-close")
    await act(async () => release())
    await waitFor(() => expect(keyVault.getSnapshot().open?.userId).toBe(USER))
    const zero = { credentialId: PASSKEY_B, output: new Uint8Array(32) }
    expect(await openWithPasskey(USER, server.keySet!, zero)).toBeNull()
    expect(await openWithPasskey(USER, server.keySet!, prfOf(PASSKEY_B, 2))).not.toBeNull()
  })

  it("追加する値が期限で消えた後に開いても、「開けるようになりました」と出さない", async () => {
    const text = await server.prepare()
    state.passkeys = [{ id: "p1", name: "iPhone", credentialID: PASSKEY_A }]
    vi.useFakeTimers({ shouldAdvanceTime: true })
    keyVault.addPendingPrf(prfOf(PASSKEY_A, 1))
    await act(async () => void render(<EncryptionSection />))
    await click("encryption-add-passkey")
    await act(async () => void vi.advanceTimersByTime(PENDING_PRF_TTL_MS + 1))
    await act(async () => openByRecoveryKey(text))
    await click("unlock-offer-skip")
    expect(await screen.findByTestId("encryption-notice")).toHaveTextContent("このパスキーを追加できませんでした")
    expect(server.api.addWrap).not.toHaveBeenCalled()
  })
})
