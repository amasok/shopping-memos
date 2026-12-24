import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import { openWithPasskey, openWithRecoveryKey } from "@/modules/e2ee/application/client/keyOperations"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { parseRecoveryKey } from "@/modules/e2ee/domain/crypto"
import {
  click,
  confirmRecoveryKey,
  PASSKEY_A,
  polyfillDialog,
  prfOf,
  server,
  serverError,
  type,
  USER,
} from "./fakeE2ee"

/** 鍵の準備の画面（#299 の 2.3） */
const state = vi.hoisted(() => ({
  passkeys: [] as { credentialID: string }[],
  evaluatePrf: vi.fn(),
  refresh: vi.fn(async () => {}),
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ refresh: state.refresh }) }))
vi.mock("@/infrastructure/auth/client", () => ({
  authClient: { useListPasskeys: () => ({ data: state.passkeys }) },
}))
vi.mock("@/lib/featureFlags", () => ({ isPasskeyEnabled: () => true }))
vi.mock("@/lib/auth/webauthnSupport", () => ({ supportsWebAuthn: () => true }))
vi.mock("@/modules/e2ee/infrastructure/webauthnPrf", () => ({ evaluatePrf: state.evaluatePrf }))

import { KeySetupFlow } from "../KeySetupFlow"

const onClose = vi.fn()
const onExisting = vi.fn()
const renderFlow = () =>
  render(<KeySetupFlow userId={USER} api={server.api} onClose={onClose} onExisting={onExisting} />)

beforeAll(polyfillDialog)
beforeEach(() => {
  server.reset()
  state.passkeys = []
  state.evaluatePrf.mockReset()
  state.refresh.mockClear()
  onClose.mockReset()
  onExisting.mockReset()
})
afterEach(() => {
  cleanup()
  keyVault.clear()
})

describe("鍵の準備", () => {
  it("鍵の準備の画面に、なくすと戻せないことが出る", () => {
    renderFlow()
    expect(screen.getByTestId("e2ee-loss-warning")).toHaveTextContent(
      "パスキーと復旧キーを両方なくすと、個人のデータは運営にも戻せません"
    )
    expect(screen.getByTestId("key-setup-intro")).toHaveTextContent("準備が終わると、個人のデータの暗号化が始まります")
  })

  it("復旧キーの最後の 4 文字を打たないと鍵の準備を終えられない", async () => {
    renderFlow()
    await click("key-setup-start")
    const key = (await screen.findByTestId("recovery-key")).textContent ?? ""
    await click("recovery-key-next")
    type("recovery-key-end", key.endsWith("0000") ? "1111" : "0000")
    await click("recovery-key-confirm")
    expect(screen.getByTestId("e2ee-error")).toHaveTextContent("復旧キーの最後の 4 文字が違います")
    expect(server.api.setup).not.toHaveBeenCalled()
  })

  it("パスキーがなければ復旧キーの包みだけで準備し、見せた復旧キーで開ける", async () => {
    renderFlow()
    await click("key-setup-start")
    const key = await confirmRecoveryKey()
    expect(await screen.findByTestId("key-setup-done")).toHaveTextContent("復旧キーで開けます")
    expect(server.keySet?.wraps.map((w) => w.kind)).toEqual(["recovery", "account"])
    expect(await openWithRecoveryKey(USER, server.keySet!, (await parseRecoveryKey(key))!)).not.toBeNull()
    expect(keyVault.getSnapshot().open).toMatchObject({ userId: USER, generation: 1 })
    expect(JSON.stringify(server.api.setup.mock.calls)).not.toContain(key)
    await click("key-setup-done-close")
    expect(onClose).toHaveBeenCalledWith(true)
  })

  it("登録したパスキーで確かめると、パスキーの包みもできる", async () => {
    state.passkeys = [{ credentialID: PASSKEY_A }]
    state.evaluatePrf.mockResolvedValue({ status: "ok", prf: prfOf(PASSKEY_A, 1) })
    renderFlow()
    await click("key-setup-start")
    await confirmRecoveryKey()
    await click("key-setup-passkey-check")
    expect(await screen.findByTestId("key-setup-result")).toHaveTextContent("パスキーか復旧キーで開けます")
    expect(state.evaluatePrf).toHaveBeenCalledWith([PASSKEY_A])
    expect(await openWithPasskey(USER, server.keySet!, prfOf(PASSKEY_A, 1))).not.toBeNull()
  })

  it("登録のときに返った PRF の値があれば、もう一度確かめずに包みを作り、使い終えた値を消す", async () => {
    state.passkeys = [{ credentialID: PASSKEY_A }]
    keyVault.addPendingPrf(prfOf(PASSKEY_A, 1))
    renderFlow()
    await click("key-setup-start")
    await confirmRecoveryKey()
    await screen.findByTestId("key-setup-done")
    expect(state.evaluatePrf).not.toHaveBeenCalled()
    expect(await openWithPasskey(USER, server.keySet!, prfOf(PASSKEY_A, 1))).not.toBeNull()
    expect(keyVault.getSnapshot().pendingPrfs).toEqual([])
  })

  it("PRF の返らないパスキーなら、そう伝えて復旧キーだけで準備できる", async () => {
    state.passkeys = [{ credentialID: PASSKEY_A }]
    state.evaluatePrf.mockResolvedValue({ status: "unsupported" })
    renderFlow()
    await click("key-setup-start")
    await confirmRecoveryKey()
    await click("key-setup-passkey-check")
    expect(screen.getByTestId("e2ee-error")).toHaveTextContent("暗号化の鍵を開くのには使えません")
    await click("key-setup-passkey-skip")
    await screen.findByTestId("key-setup-done")
    expect(server.keySet?.wraps.some((w) => w.kind === "passkey")).toBe(false)
  })

  it("2 台で同時に準備して負けたら、復旧キーを破棄するよう出してから、残った組の解除へ進む", async () => {
    renderFlow()
    await click("key-setup-start")
    // 復旧キーを見ている間に、ほかの端末が準備を終えた
    await server.prepare()
    const winner = server.keySet
    await confirmRecoveryKey()
    expect(await screen.findByTestId("key-setup-lost-message")).toHaveTextContent(
      "先ほど表示した復旧キーは使われません。破棄してください"
    )
    expect(keyVault.getSnapshot().open).toBeNull()
    await click("key-setup-open-existing")
    expect(onExisting).toHaveBeenCalledWith(winner)
    expect(server.keySet).toBe(winner)
  })

  it("始める前に鍵の組があれば、復旧キーを見せずに解除へ進む", async () => {
    renderFlow()
    await server.prepare()
    await click("key-setup-start")
    expect(onExisting).toHaveBeenCalledWith(server.keySet)
    expect(screen.queryByTestId("recovery-key")).toBeNull()
  })

  it("送れたか分からないときは控えを捨てないよう出し、同じ内容を送り直す", async () => {
    server.api.setup.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    renderFlow()
    await click("key-setup-start")
    await confirmRecoveryKey()
    expect(await screen.findByTestId("e2ee-error")).toHaveTextContent("控えた復旧キーは捨てずに")
    await click("key-setup-retry-send")
    await screen.findByTestId("key-setup-done")
    expect(server.api.setup.mock.calls[1][0]).toEqual(server.api.setup.mock.calls[0][0])
  })

  it("消したパスキーの包みは断られるので、復旧キーだけで準備する", async () => {
    state.passkeys = [{ credentialID: PASSKEY_A }]
    keyVault.addPendingPrf(prfOf(PASSKEY_A, 1))
    server.api.setup.mockRejectedValueOnce(serverError("E2EE_PASSKEY_NOT_FOUND", "BAD_REQUEST"))
    renderFlow()
    await click("key-setup-start")
    await confirmRecoveryKey()
    await screen.findByTestId("key-setup-done")
    expect(server.api.setup.mock.calls[1][0].passkeyWraps).toEqual([])
  })

  describe("別のタブで利用者が替わっていたとき", () => {
    const changed = () => serverError("SESSION_USER_CHANGED", "UNAUTHORIZED")

    it("準備を送り直さずに止め、控えを捨てないよう出して、画面の利用者を読み直す", async () => {
      server.api.setup.mockRejectedValue(changed())
      renderFlow()
      await click("key-setup-start")
      await confirmRecoveryKey()
      expect(await screen.findByTestId("e2ee-error")).toHaveTextContent("控えた復旧キーは")
      expect(screen.getByTestId("key-setup-intro")).toBeInTheDocument()
      expect(screen.queryByTestId("key-setup-retry-send")).toBeNull()
      expect(server.api.setup).toHaveBeenCalledTimes(1)
      expect(state.refresh).toHaveBeenCalledTimes(1)
      expect(keyVault.getSnapshot().open).toBeNull()
    })

    it("消したパスキーを除いた送り直しが断られたら、それ以上送らない", async () => {
      state.passkeys = [{ credentialID: PASSKEY_A }]
      keyVault.addPendingPrf(prfOf(PASSKEY_A, 1))
      server.api.setup
        .mockRejectedValueOnce(serverError("E2EE_PASSKEY_NOT_FOUND", "BAD_REQUEST"))
        .mockRejectedValue(changed())
      renderFlow()
      await click("key-setup-start")
      await confirmRecoveryKey()
      await screen.findByTestId("key-setup-intro")
      expect(server.api.setup).toHaveBeenCalledTimes(2)
      expect(state.refresh).toHaveBeenCalledTimes(1)
      expect(keyVault.getSnapshot().open).toBeNull()
    })

    it("始めるときに分かれば、復旧キーを見せない", async () => {
      server.api.getKeySet.mockRejectedValue(changed())
      renderFlow()
      await click("key-setup-start")
      expect(await screen.findByTestId("e2ee-error")).toHaveTextContent("アカウントが替わった")
      expect(screen.queryByTestId("recovery-key")).toBeNull()
      expect(state.refresh).toHaveBeenCalledTimes(1)
    })
  })

  it("復旧キーを見せた後にやめるときは、控えが使えないことを伝える。鍵は作られない", async () => {
    renderFlow()
    await click("key-setup-start")
    await click("key-dialog-close")
    expect(screen.getByText(/いまやめると、表示した復旧キーは使えません/)).toBeInTheDocument()
    await click("key-setup-leave")
    expect(onClose).toHaveBeenCalledWith(false)
    expect(server.api.setup).not.toHaveBeenCalled()
    expect(server.keySet).toBeNull()
  })
})
