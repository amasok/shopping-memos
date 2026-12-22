import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { recordSignIn, resetSignIns } from "@/lib/auth/pageSession"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"

/** パスキーのログインで返った PRF の値の受け渡し（#299 の 2.1・2.2） */
const state = vi.hoisted(() => ({
  signIn: vi.fn(),
  refresh: vi.fn(),
  replace: vi.fn(),
  loadGuest: vi.fn(),
}))
vi.mock("@/modules/e2ee/infrastructure/webauthnPrf", () => ({ signInWithPasskey: state.signIn }))
vi.mock("@/infrastructure/auth/client", () => ({ authClient: {} }))
vi.mock("@/lib/featureFlags", () => ({ isPasskeyEnabled: () => true }))
vi.mock("@/lib/auth/webauthnSupport", () => ({
  supportsWebAuthn: () => true,
  supportsConditionalUI: async () => false,
}))
vi.mock("@/lib/db/guestData", () => ({
  loadGuestDataForMerge: state.loadGuest,
  hasGuestDataToMerge: (data: { has: boolean }) => data.has,
}))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: null, status: "unauthenticated", sessionKnown: true, refresh: state.refresh }),
}))
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: state.replace }) }))
vi.mock("../useTurnstile", () => ({
  useTurnstile: () => ({ containerRef: { current: null }, getToken: async () => "t" }),
}))
vi.mock("../TurnstileChallenge", () => ({ TurnstileChallenge: () => null }))

import { LoginForm } from "../LoginForm"

let assign: ReturnType<typeof vi.fn>
let output: Uint8Array<ArrayBuffer>

beforeEach(() => {
  output = new Uint8Array(32).fill(3)
  state.signIn.mockReset().mockResolvedValue({ error: null, userId: "u1", prf: { credentialId: "c1", output } })
  state.refresh.mockReset().mockResolvedValue(undefined)
  state.replace.mockReset()
  state.loadGuest.mockReset().mockResolvedValue({ has: false })
  assign = vi.fn()
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...window.location, origin: "http://localhost:3000", assign },
  })
})
afterEach(() => {
  cleanup()
  resetSignIns()
  keyVault.clear()
})

async function signIn(callbackUrl = "/groups/g1") {
  render(<LoginForm callbackUrl={callbackUrl} />)
  await act(async () => {
    fireEvent.click(screen.getByTestId("passkey-login"))
  })
}

describe("パスキーのログインの後の移り方", () => {
  it("PRF の値が返ったら、メモリに置いたまま、読み込み直さずに戻り先へ移る", async () => {
    await signIn()
    expect(state.replace).toHaveBeenCalledWith("/groups/g1")
    expect(assign).not.toHaveBeenCalled()
    expect(keyVault.getSnapshot().pendingPrfs).toEqual([{ credentialId: "c1", output: new Uint8Array(32).fill(3) }])
    expect(state.refresh.mock.invocationCallOrder[0]).toBeLessThan(state.replace.mock.invocationCallOrder[0])
  })

  it("戻り先が別のオリジンなら、ホームに移る", async () => {
    await signIn("https://evil.example.com/")
    expect(state.replace).toHaveBeenCalledWith("/")
  })

  it("PRF の値が返らなければ、今までどおり読み込み直して移る", async () => {
    state.signIn.mockResolvedValue({ error: null, userId: "u1", prf: null })
    await signIn()
    expect(assign).toHaveBeenCalledWith("/groups/g1")
    expect(state.replace).not.toHaveBeenCalled()
  })

  it("ログインの処理の間に、同じユーザーのログインが画面に伝わっていても、読み込み直さない", async () => {
    state.loadGuest.mockImplementation(async () => {
      recordSignIn("u1")
      return { has: false }
    })
    await signIn()
    expect(state.replace).toHaveBeenCalledWith("/groups/g1")
  })

  it.each([
    ["この画面で前にログイン中だった（セッションが切れた）", () => recordSignIn("u1")],
    ["この画面で別の人がログイン中だった", () => recordSignIn("u0")],
    ["ゲストのデータがある", () => state.loadGuest.mockResolvedValue({ has: true })],
    ["ゲストのデータを確かめられない", () => state.loadGuest.mockRejectedValue(new Error("x"))],
    ["ログインの状態を読み直せない", () => state.refresh.mockRejectedValue(new Error("x"))],
  ])("%s ときは、PRF の値を消してから読み込み直して移る", async (_label, arrange) => {
    arrange()
    await signIn()
    expect(assign).toHaveBeenCalledWith("/groups/g1")
    expect(keyVault.getSnapshot().pendingPrfs).toEqual([])
    expect(output.every((b) => b === 0)).toBe(true)
  })
})
