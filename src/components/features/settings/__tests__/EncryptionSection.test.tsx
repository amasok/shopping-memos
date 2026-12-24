import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import {
  click,
  confirmRecoveryKey,
  openByRecoveryKey,
  PASSKEY_A,
  PASSKEY_B,
  polyfillDialog,
  prfOf,
  server,
  serverError,
  type,
  USER,
} from "@/components/features/e2ee/__tests__/fakeE2ee"
import { ResetCopySaveError } from "@/infrastructure/sync/resetCopy"
import { openWithPasskey, openWithRecoveryKey } from "@/modules/e2ee/application/client/keyOperations"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { parseRecoveryKey } from "@/modules/e2ee/domain/crypto"

/** 設定画面の「暗号化」の欄（#299 の 2.4） */
const state = vi.hoisted(() => ({
  passkeys: [] as { id: string; name: string; credentialID: string }[],
  disabled: false,
  evaluatePrf: vi.fn(),
  resetUserDbAfter: vi.fn(),
  groups: [] as { groupId: string; isMember: boolean; state: string }[],
}))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: { id: "11111111-1111-4111-8111-111111111111", name: "太郎" }, status: "authenticated" }),
}))
vi.mock("@/hooks/useOnlineOnly", () => ({
  useOnlineOnly: () => ({ disabled: state.disabled, hint: state.disabled ? "オンラインのときに使えます" : null }),
}))
vi.mock("@/infrastructure/auth/client", () => ({
  authClient: { useListPasskeys: () => ({ data: state.passkeys }) },
}))
vi.mock("@/lib/featureFlags", () => ({ isPasskeyEnabled: () => true }))
vi.mock("@/lib/auth/webauthnSupport", () => ({ supportsWebAuthn: () => true }))
vi.mock("@/lib/auth/deviceCleanup", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/deviceCleanup")>()),
  resetUserDbAfter: state.resetUserDbAfter,
}))
vi.mock("@/modules/e2ee/infrastructure/groupKeyStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/modules/e2ee/infrastructure/groupKeyStore")>()),
  userGroupKeyStore: () => ({ read: async () => ({ groups: state.groups }) }),
}))
vi.mock("@/modules/e2ee/infrastructure/webauthnPrf", () => ({ evaluatePrf: state.evaluatePrf }))
vi.mock("@/components/features/e2ee/useE2eeApi", async (importOriginal) => {
  const fake = await import("@/components/features/e2ee/__tests__/fakeE2ee")
  return {
    ...(await importOriginal<typeof import("@/components/features/e2ee/useE2eeApi")>()),
    useE2eeApi: () => fake.server.api,
    useKeySet: fake.useFakeKeySet,
  }
})

import { EncryptionSection } from "../EncryptionSection"

let assign: ReturnType<typeof vi.fn>
const DAY = 24 * 60 * 60 * 1000
const renderSection = () => act(async () => void render(<EncryptionSection />))

function requested(executeAfter: number) {
  server.patch({
    resetRequestedAt: new Date(executeAfter - 7 * DAY),
    resetExecuteAfter: new Date(executeAfter),
    resetExpiresAt: new Date(executeAfter + 7 * DAY),
  })
}

beforeAll(polyfillDialog)
beforeEach(() => {
  server.reset()
  state.passkeys = []
  state.groups = []
  state.disabled = false
  state.evaluatePrf.mockReset()
  state.resetUserDbAfter.mockReset().mockImplementation(async (_id: string, work: () => Promise<unknown>) => {
    await work()
  })
  assign = vi.fn()
  Object.defineProperty(window, "location", { configurable: true, value: { ...window.location, assign } })
})
afterEach(() => {
  cleanup()
  keyVault.clear()
})

describe("状態とパスキー", () => {
  it("鍵がなければ「まだ準備していません」と、準備の入口を出す", async () => {
    await renderSection()
    expect(screen.getByTestId("encryption-status")).toHaveTextContent("まだ準備していません")
    await click("encryption-setup")
    expect(screen.getByTestId("key-setup")).toBeInTheDocument()
    expect(screen.queryByTestId("encryption-recreate-recovery")).toBeNull()
  })

  it("パスキーごとに「鍵を開ける／開けない」を出し、開けないものを開けるようにできる", async () => {
    state.passkeys = [
      { id: "p1", name: "iPhone", credentialID: PASSKEY_A },
      { id: "p2", name: "Mac", credentialID: PASSKEY_B },
    ]
    await server.prepare([prfOf(PASSKEY_A, 1)])
    await renderSection()
    const [iphone, mac] = screen.getAllByTestId("encryption-passkey")
    expect(iphone).toHaveTextContent("鍵を開ける")
    expect(mac).toHaveTextContent("鍵を開けない")

    state.evaluatePrf
      .mockResolvedValueOnce({ status: "ok", prf: prfOf(PASSKEY_B, 2) })
      .mockResolvedValueOnce({ status: "ok", prf: prfOf(PASSKEY_A, 1) })
    await click("encryption-add-passkey")
    await click("unlock-passkey")
    expect(await screen.findByTestId("encryption-notice")).toHaveTextContent("このパスキーでも鍵を開けるようになりました")
    expect(state.evaluatePrf).toHaveBeenNthCalledWith(1, [PASSKEY_B])
    expect(await openWithPasskey(USER, server.keySet!, prfOf(PASSKEY_B, 2))).not.toBeNull()
    expect(screen.queryByTestId("encryption-add-passkey")).toBeNull()
  })

  it("PRF の返らないパスキーは、使えないと伝えて何も変えない", async () => {
    state.passkeys = [{ id: "p1", name: "iPhone", credentialID: PASSKEY_A }]
    await server.prepare()
    state.evaluatePrf.mockResolvedValue({ status: "unsupported" })
    await renderSection()
    await click("encryption-add-passkey")
    expect(screen.getByTestId("encryption-notice")).toHaveTextContent("暗号化の鍵を開くのには使えません")
    expect(server.api.addWrap).not.toHaveBeenCalled()
  })

  it("鍵を開くと「開いています」に変わる", async () => {
    const key = await server.prepare()
    await renderSection()
    expect(screen.getByTestId("encryption-open-state")).toHaveTextContent("閉じています")
    await click("encryption-unlock")
    await openByRecoveryKey(key)
    await waitFor(() => expect(screen.getByTestId("encryption-open-state")).toHaveTextContent("開いています"))
  })

  it("オフラインではどの操作も押せない", async () => {
    state.disabled = true
    await server.prepare()
    await renderSection()
    for (const id of ["encryption-unlock", "encryption-recreate-recovery", "reset-open"]) {
      expect(screen.getByTestId(id)).toBeDisabled()
    }
  })
})

describe("復旧キーの作り直し", () => {
  it("復旧キーを作り直すと古い復旧キーでは開けない", async () => {
    const oldKey = await server.prepare()
    await renderSection()
    await click("encryption-recreate-recovery")
    await openByRecoveryKey(oldKey)
    const newKey = await confirmRecoveryKey()
    await screen.findByTestId("recreate-done")
    expect(newKey).not.toBe(oldKey)
    const open = async (key: string) => openWithRecoveryKey(USER, server.keySet!, (await parseRecoveryKey(key))!)
    expect(await open(oldKey)).toBeNull()
    expect(await open(newKey)).not.toBeNull()
  })

  it("控えを確かめる前にやめれば、今までの復旧キーを使える", async () => {
    const oldKey = await server.prepare()
    await renderSection()
    await click("encryption-recreate-recovery")
    await openByRecoveryKey(oldKey)
    await screen.findByTestId("recovery-key")
    await click("key-dialog-close")
    expect(server.api.replaceRecovery).not.toHaveBeenCalled()
  })

  it("応答だけが届かなかったら、サーバーにあるかを確かめて完了にする", async () => {
    const oldKey = await server.prepare()
    const replace = server.api.replaceRecovery.getMockImplementation()!
    server.api.replaceRecovery.mockImplementationOnce(async (input) => {
      await replace(input)
      throw new TypeError("Failed to fetch")
    })
    await renderSection()
    await click("encryption-recreate-recovery")
    await openByRecoveryKey(oldKey)
    await confirmRecoveryKey()
    await screen.findByTestId("recreate-done")
  })

  it("届かなかったら、どちらの控えも捨てないよう出し、送り直せる", async () => {
    const oldKey = await server.prepare()
    server.api.replaceRecovery.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    await renderSection()
    await click("encryption-recreate-recovery")
    await openByRecoveryKey(oldKey)
    await confirmRecoveryKey()
    expect(await screen.findByTestId("e2ee-error")).toHaveTextContent("両方とも捨てずに")
    await click("recreate-retry")
    await screen.findByTestId("recreate-done")
  })
})

describe("消して作り直す", () => {
  it("確認の文字を打つまで申し込めない", async () => {
    await server.prepare()
    await renderSection()
    await click("reset-open")
    type("reset-confirmation", "消す")
    expect(screen.getByTestId("reset-submit")).toBeDisabled()
    type("reset-confirmation", "削除")
    await click("reset-submit")
    expect(server.api.requestReset).toHaveBeenCalledWith({ confirmation: "削除" })
  })

  it("ログインから時間がたっていたら、ログインし直すよう案内する", async () => {
    await server.prepare()
    server.api.requestReset.mockRejectedValue(serverError("SESSION_NOT_FRESH", "FORBIDDEN"))
    await renderSection()
    await click("reset-open")
    type("reset-confirmation", "削除")
    await click("reset-submit")
    expect(screen.getByTestId("reset-reauth")).toBeInTheDocument()
  })

  it("7 日の間は実行できず、鍵を開けば取り消せる", async () => {
    const key = await server.prepare()
    requested(Date.now() + DAY)
    await renderSection()
    expect(screen.getByTestId("reset-pending")).toHaveTextContent("個人のデータを消す申し込みがあります")
    expect(screen.queryByTestId("reset-execute")).toBeNull()
    await click("reset-cancel")
    await openByRecoveryKey(key)
    await waitFor(() => expect(screen.queryByTestId("reset-pending")).toBeNull())
    expect(server.api.cancelReset).toHaveBeenCalledTimes(1)
  })

  it("期限を過ぎた申し込みは出さない", async () => {
    await server.prepare()
    requested(Date.now() - 8 * DAY)
    await renderSection()
    expect(screen.queryByTestId("reset-pending")).toBeNull()
  })

  it("実行すると端末のデータも空にして、画面を読み込み直す", async () => {
    await server.prepare()
    requested(Date.now() - DAY)
    await renderSection()
    await click("reset-execute")
    await act(async () => screen.getByRole("button", { name: "消して作り直す" }).click())
    expect(state.resetUserDbAfter).toHaveBeenCalledWith(USER, expect.any(Function), { withoutCopy: false })
    expect(server.api.executeReset).toHaveBeenCalledTimes(1)
    expect(assign).toHaveBeenCalledWith("/")
  })

  describe("暗号化したグループに入っているとき（#300）", () => {
    const LOST = "ほかのメンバーに鍵を渡し直してもらうまで読めません。鍵を持つ人がほかにいないグループのデータは戻せません"
    beforeEach(() => {
      state.groups = [{ groupId: "g1", isMember: true, state: "encrypted" }]
    })

    it("鍵が閉じたまま申し込むと、グループのデータも渡し直しまで読めないと示す", async () => {
      await server.prepare()
      await renderSection()
      await click("reset-open")
      expect(await screen.findByTestId("reset-group-keys")).toHaveTextContent(LOST)
    })

    it("鍵が開いていれば写しが残るので示さず、写せなかったときに示す", async () => {
      const key = await server.prepare()
      await renderSection()
      await click("encryption-unlock")
      await openByRecoveryKey(key)
      await waitFor(() => expect(screen.getByTestId("encryption-open-state")).toHaveTextContent("開いています"))
      await click("reset-open")
      await act(async () => {})
      expect(screen.queryByTestId("reset-group-keys")).toBeNull()
      server.api.requestReset.mockRejectedValue(new ResetCopySaveError())
      type("reset-confirmation", "削除")
      await click("reset-submit")
      expect(await screen.findByTestId("reset-group-keys")).toHaveTextContent(LOST)
    })

    it("実行の確認でも示す", async () => {
      await server.prepare()
      requested(Date.now() - DAY)
      await renderSection()
      await click("reset-execute")
      expect(screen.getByText(/この端末にグループの鍵の写しがなければ/)).toHaveTextContent(LOST)
    })

    it.each([
      ["平文のグループだけ", [{ groupId: "g1", isMember: true, state: "plain" }]],
      ["もうメンバーでない", [{ groupId: "g1", isMember: false, state: "encrypted" }]],
    ])("%s なら、今までどおりの文にする", async (_, groups) => {
      state.groups = groups
      await server.prepare()
      await renderSection()
      await click("reset-open")
      await act(async () => {})
      expect(screen.queryByTestId("reset-group-keys")).toBeNull()
    })
  })

  it("暗号化の説明に、グループの分が書いてある（#300）", async () => {
    await renderSection()
    expect(screen.getByText(/読めるのは、グループの鍵を持つメンバーだけです/)).toBeInTheDocument()
    expect(screen.getByText("まだ暗号化していないグループのデータ")).toBeInTheDocument()
    expect(screen.getByText(/鍵を持つメンバーがだれもいなくなると、運営にも戻せません/)).toBeInTheDocument()
  })

  it("端末のデータを写せなければ、サーバーに頼まずに止めて理由を出す", async () => {
    await server.prepare()
    requested(Date.now() - DAY)
    state.resetUserDbAfter.mockRejectedValueOnce(new ResetCopySaveError())
    await renderSection()
    expect(screen.queryByTestId("reset-execute-without-copy")).toBeNull()
    await click("reset-execute")
    await act(async () => screen.getByRole("button", { name: "消して作り直す" }).click())
    expect(screen.getByTestId("e2ee-error")).toHaveTextContent("この端末にデータの写しを残せませんでした")
    expect(assign).not.toHaveBeenCalled()

    // 写しを残さないと選べば進める（もう一度確かめる）
    await click("reset-execute-without-copy")
    expect(state.resetUserDbAfter).toHaveBeenCalledTimes(1)
    await act(async () => screen.getByRole("button", { name: "写さずに消す" }).click())
    expect(state.resetUserDbAfter).toHaveBeenLastCalledWith(USER, expect.any(Function), { withoutCopy: true })
    expect(assign).toHaveBeenCalledWith("/")
  })
})
