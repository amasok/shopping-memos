import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { createKeySet, openWithPasskey, openWithRecoveryKey } from "@/modules/e2ee/application/client/keyOperations"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { generateRecoveryKey, parseRecoveryKey, toBase64Url } from "@/modules/e2ee/domain/crypto"
import {
  click,
  confirmRecoveryKey,
  openByRecoveryKey,
  PASSKEY_A,
  polyfillDialog,
  prfOf,
  server,
  serverError,
  USER,
} from "./fakeE2ee"
import type { KeySet } from "../useE2eeApi"

/** 鍵の準備と解除を壊しにいくテスト（#299 の段階 2） */
const state = vi.hoisted(() => ({
  auth: {} as Record<string, unknown>,
  evaluatePrf: vi.fn(),
  passkeys: [] as { id: string; name: string; credentialID: string }[],
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => state.auth }))
vi.mock("@/contexts/DataMergeContext", () => ({ useDataMerge: () => ({ isMergeCompleted: true, error: null }) }))
vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ replace: vi.fn() }) }))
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
    useKeySet: fake.useFakeKeySet,
  }
})

import { EncryptionGate } from "../EncryptionGate"
import { KeySetupFlow } from "../KeySetupFlow"

const OTHER = "22222222-2222-4222-8222-222222222222"
const signIn = (id: string | null) => {
  state.auth = id
    ? { user: { id, name: "太郎" }, status: "authenticated", sessionCreatedAt: new Date() }
    : { user: null, status: "unauthenticated", sessionCreatedAt: null }
}

/** 端末の保存場所と URL に出ている文字列の全部 */
const persisted = () =>
  JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + window.location.href + document.cookie

function expectNotPersisted(recoveryKey: string, prfFill: number) {
  const prf = new Uint8Array(32).fill(prfFill)
  const text = persisted()
  for (const secret of [recoveryKey, recoveryKey.replaceAll("-", ""), toBase64Url(prf), Array.from(prf).join(",")]) {
    expect(text).not.toContain(secret)
  }
}

beforeAll(polyfillDialog)
beforeEach(() => {
  server.reset()
  localStorage.clear()
  sessionStorage.clear()
  state.passkeys = []
  state.evaluatePrf.mockReset()
  signIn(USER)
})
afterEach(() => {
  cleanup()
  keyVault.clear()
})

async function renderSetup() {
  const onClose = vi.fn()
  const onExisting = vi.fn()
  await act(async () => {
    render(<KeySetupFlow userId={USER} api={server.api} onClose={onClose} onExisting={onExisting} />)
  })
  return { onClose, onExisting }
}

describe("鍵の準備の連打と通信の失敗", () => {
  it("「準備を始める」を 2 回続けて押しても、鍵の組の確かめは 1 回だけで、復旧キーは 1 つ", async () => {
    await renderSetup()
    const button = screen.getByTestId("key-setup-start")
    let release!: () => void
    const held = new Promise<null>((resolve) => (release = () => resolve(null)))
    server.api.getKeySet.mockImplementation(() => held)
    // 実際の画面と同じく、押すごとに描き直しが入る
    fireEvent.click(button)
    fireEvent.click(button)
    await act(async () => release())
    await screen.findByTestId("recovery-key")
    expect(server.api.getKeySet).toHaveBeenCalledTimes(1)
  })

  it("鍵の組の確かめがオフラインで失敗したら、復旧キーを見せない", async () => {
    server.api.getKeySet.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    await renderSetup()
    await click("key-setup-start")
    expect(screen.queryByTestId("recovery-key")).toBeNull()
    expect(screen.getByTestId("e2ee-error")).toBeInTheDocument()
  })

  it.each([
    ["429", () => serverError("RATE_LIMITED", "TOO_MANY_REQUESTS")],
    ["500", () => serverError("boom", "INTERNAL_SERVER_ERROR")],
    ["401", () => serverError("UNAUTHORIZED", "UNAUTHORIZED")],
  ])("setup が %s なら、鍵を開かず送り直せて、控えた復旧キーで開ける鍵の組ができる", async (_label, error) => {
    server.api.setup.mockRejectedValueOnce(error())
    await renderSetup()
    await click("key-setup-start")
    const text = await confirmRecoveryKey()
    await screen.findByTestId("key-setup-retry")
    expect(keyVault.getSnapshot().open).toBeNull()
    expectNotPersisted(text, 0x5a)
    await click("key-setup-retry-send")
    await screen.findByTestId("key-setup-done")
    const secret = (await parseRecoveryKey(text))!
    expect(await openWithRecoveryKey(USER, server.keySet!, secret)).not.toBeNull()
  })

  it("準備を終えても、復旧キーと PRF の値は端末の保存場所と URL に出ない", async () => {
    state.passkeys = [{ id: "p1", name: "a", credentialID: PASSKEY_A }]
    keyVault.addPendingPrf(prfOf(PASSKEY_A, 0x5a))
    await renderSetup()
    await click("key-setup-start")
    const text = await confirmRecoveryKey()
    await screen.findByTestId("key-setup-done")
    expectNotPersisted(text, 0x5a)
    expect(keyVault.getSnapshot().pendingPrfs).toEqual([])
  })

  it("自分の一覧にないパスキー（前の利用者の分）の PRF の値では、包みを作らない", async () => {
    keyVault.addPendingPrf(prfOf(PASSKEY_A, 1))
    await renderSetup()
    await click("key-setup-start")
    await confirmRecoveryKey()
    await screen.findByTestId("key-setup-done")
    expect(server.api.setup.mock.calls[0][0].passkeyWraps).toEqual([])
  })
})

describe("利用者の切り替え", () => {
  it("ログアウトすると鍵も PRF の値も捨て、次の利用者には開いた状態を引き継がない", async () => {
    await server.prepare([prfOf(PASSKEY_A, 4)])
    keyVault.addPendingPrf(prfOf(PASSKEY_A, 4))
    let view!: ReturnType<typeof render>
    await act(async () => {
      view = render(<EncryptionGate />)
    })
    await waitFor(() => expect(keyVault.getSnapshot().open?.userId).toBe(USER))
    keyVault.addPendingPrf(prfOf(PASSKEY_A, 4))
    const leftover = keyVault.getSnapshot().pendingPrfs[0]
    signIn(OTHER)
    await act(async () => view.rerender(<EncryptionGate />))
    expect(keyVault.getSnapshot().open).toBeNull()
    expect(keyVault.getSnapshot().pendingPrfs).toEqual([])
    expect(leftover.output.every((b) => b === 0)).toBe(true)
  })

  it("解除の画面を出したまま利用者が替わったら、画面を閉じて前の利用者の鍵の組を使わない", async () => {
    await server.prepare()
    let view!: ReturnType<typeof render>
    await act(async () => {
      view = render(<EncryptionGate />)
    })
    expect(screen.getByTestId("key-unlock")).toBeInTheDocument()
    server.reset()
    signIn(null)
    await act(async () => view.rerender(<EncryptionGate />))
    expect(screen.queryByTestId("key-unlock")).toBeNull()
  })
})

describe("サーバーが返す鍵の組が信用できないとき", () => {
  async function keySetFor(userId: string) {
    const { secret } = await generateRecoveryKey()
    const prf = prfOf(PASSKEY_A, 8)
    await server.prepare()
    const { input } = await createKeySet({ userId, generation: 1, recoverySecret: secret, passkeys: [prf] })
    const wraps = [
      { id: "r", kind: "recovery", ref: "", target: "account_key", targetVersion: 1, wrapped: input.recoveryWrap },
      { id: "a", kind: "account", ref: "", target: "data_key", targetVersion: 1, wrapped: input.accountWrap },
    ]
    return { secret, keySet: { ...server.keySet!, wraps: wraps as unknown as KeySet["wraps"] } }
  }

  it("ほかの利用者の包みに差し替えると、復旧キーが合っても解けない", async () => {
    const { secret, keySet } = await keySetFor(OTHER)
    expect(await openWithRecoveryKey(USER, keySet, secret)).toBeNull()
  })

  it("世代の違う包みは使わない", async () => {
    const { secret, keySet } = await keySetFor(USER)
    expect(await openWithRecoveryKey(USER, { ...keySet, generation: 2 }, secret)).toBeNull()
    expect(await openWithPasskey(USER, { ...keySet, generation: 2 }, prfOf(PASSKEY_A, 8))).toBeNull()
  })

  it("壊れた包み（形の違う文字列・空）は例外にせず開かない", async () => {
    const { secret, keySet } = await keySetFor(USER)
    for (const wrapped of ["", "w1.", "<script>alert(1)</script>", "w1." + "A".repeat(10_000)]) {
      const broken = { ...keySet, wraps: keySet.wraps.map((wrap) => ({ ...wrap, wrapped })) }
      expect(await openWithRecoveryKey(USER, broken, secret)).toBeNull()
    }
  })
})

describe("包みの作り直しの途中の失敗", () => {
  it("古い包みを消した後に追加が失敗しても、復旧キーの包みは残り、復旧キーで開ける", async () => {
    const text = await server.prepare([prfOf(PASSKEY_A, 9)])
    server.api.addWrap.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    keyVault.addPendingPrf(prfOf(PASSKEY_A, 1))
    await act(async () => void render(<EncryptionGate />))
    await screen.findByTestId("recovery-key-input")
    await act(async () => openByRecoveryKey(text))
    // 黙って期限なしで置かず、送れなかったことを出して選んでもらう
    await screen.findByTestId("unlock-offer")
    expect(screen.getByTestId("e2ee-error")).toHaveTextContent("通信できませんでした")
    expect(keyVault.getSnapshot().open).toBeNull()
    await click("unlock-offer-skip")
    await waitFor(() => expect(keyVault.getSnapshot().open).not.toBeNull())
    expect(server.api.deleteWrap).toHaveBeenCalledTimes(1)
    const secret = (await parseRecoveryKey(text))!
    expect(await openWithRecoveryKey(USER, server.keySet!, secret)).not.toBeNull()
  })
})
