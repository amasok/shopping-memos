import "fake-indexeddb/auto"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import { readResetCopyView, saveResetCopy, settleResetCopy } from "@/infrastructure/sync/resetCopy"
import { deleteUserDb, getUserDb } from "@/lib/db/userDb"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { deviceKeyStore } from "@/modules/e2ee/infrastructure/deviceKeyStore"
import { setDeviceTimeZone } from "@/test/timeZone"
import { newValueKey } from "@/test/valueKey"
import { click, confirmRecoveryKey, openByRecoveryKey, polyfillDialog, server, serverError, type, USER } from "./fakeE2ee"

/** 作り直しの端末の流れの画面（#299 の 3.7） */
const state = vi.hoisted(() => ({ pathname: "/" }))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: { id: "11111111-1111-4111-8111-111111111111", name: "太郎" }, status: "authenticated" }),
}))
vi.mock("@/contexts/DataMergeContext", () => ({ useDataMerge: () => ({ isMergeCompleted: true, error: null }) }))
vi.mock("next/navigation", () => ({ usePathname: () => state.pathname, useRouter: () => ({ replace: vi.fn() }) }))
vi.mock("@/hooks/useOnlineOnly", () => ({ useOnlineOnly: () => ({ disabled: false, hint: null }) }))
vi.mock("@/infrastructure/auth/client", () => ({ authClient: { useListPasskeys: () => ({ data: [] }) } }))
vi.mock("@/lib/featureFlags", () => ({ isPasskeyEnabled: () => true }))
vi.mock("@/lib/auth/webauthnSupport", () => ({ supportsWebAuthn: () => true }))
vi.mock("@/modules/e2ee/infrastructure/webauthnPrf", () => ({ evaluatePrf: vi.fn() }))
vi.mock("../useE2eeApi", async (importOriginal) => {
  const fake = await import("./fakeE2ee")
  return {
    ...(await importOriginal<typeof import("../useE2eeApi")>()),
    useE2eeApi: () => fake.server.api,
    useKeySet: fake.useFakeKeySet,
  }
})

import { EncryptionSection } from "@/components/features/settings/EncryptionSection"
import { EncryptionGate } from "../EncryptionGate"

const DAY = 24 * 60 * 60 * 1000
const requested = (executeAfter: number) => ({
  resetRequestedAt: new Date(executeAfter - 7 * DAY),
  resetExecuteAfter: new Date(executeAfter),
  resetExpiresAt: new Date(executeAfter + 7 * DAY),
})
const show = (what: "gate" | "settings") => {
  state.pathname = what === "gate" ? "/" : "/settings"
  return act(async () => void render(what === "gate" ? <EncryptionGate /> : <EncryptionSection />))
}
const isOpen = () => keyVault.getSnapshot().open?.userId === USER

/** 鍵を準備し、この端末で開いて、個人のタグを 1 つ置く */
async function openDevice(): Promise<string> {
  const key = await server.prepare()
  await show("gate")
  await screen.findByTestId("recovery-key-input")
  await openByRecoveryKey(key)
  // 鍵の保存が終わって画面が閉じるまで待つ。DB に見えただけで閉じると、ログアウトとみなされて、置いた鍵が消える（#386）
  await waitFor(() => expect(screen.queryByTestId("key-unlock")).toBeNull())
  expect((await deviceKeyStore.read(USER))?.generation).toBe(1)
  const at = new Date()
  await getUserDb(USER).tags.add({ id: "t1", name: "食品", createdAt: at, updatedAt: at } as never)
  return key
}
/** 開き直す（端末に残した鍵で開く） */
async function reopen(what: "gate" | "settings" = "gate") {
  cleanup()
  await show(what)
}

beforeAll(polyfillDialog)
beforeEach(() => {
  server.reset()
  localStorage.clear()
  sessionStorage.clear()
})
afterEach(async () => {
  cleanup()
  keyVault.clear()
  vi.restoreAllMocks()
  await deleteUserDb(USER)
})

describe("鍵を開いた端末への申し込みの知らせ", () => {
  it("消える日付と「取り消す」を全画面で出し、鍵を開いて取り消せる", async () => {
    setDeviceTimeZone()
    const key = await server.prepare()
    const at = Date.now() + 3 * DAY
    server.patch(requested(at))
    await show("gate")
    await screen.findByTestId("recovery-key-input")
    expect(screen.queryByTestId("reset-alert")).toBeNull()
    await openByRecoveryKey(key)
    const alert = await screen.findByTestId("reset-alert")
    // 端末の時刻帯によらず、メールと同じ日本時間
    const jst = new Date(at + 9 * 60 * 60 * 1000)
    expect(alert).toHaveTextContent("個人のデータを消す申し込みがあります")
    expect(alert).toHaveTextContent(
      `${jst.getUTCMonth() + 1}月${jst.getUTCDate()}日 ${jst.toISOString().slice(11, 16)} に消えます`
    )
    expect(alert).toHaveTextContent("心当たりがなければ取り消してください")
    await click("reset-alert-cancel")
    await click("unlock-stored")
    await waitFor(() => expect(server.api.cancelReset).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByTestId("reset-alert")).toBeNull())
  })

  it("閉じても、次に開き直したときにまた出る", async () => {
    await openDevice()
    act(() => server.patch(requested(Date.now() + DAY)))
    await click("reset-alert-close")
    expect(screen.queryByTestId("reset-alert")).toBeNull()
    await reopen()
    expect(await screen.findByTestId("reset-alert")).toBeInTheDocument()
  })
})

describe("作り直しの後の端末", () => {
  it("鍵が開いていた端末では、新しい鍵の準備の後に、書き戻すかを聞く", async () => {
    await openDevice()
    await act(async () => server.patch({ generation: 2, ready: false, wraps: [] }))
    await screen.findByTestId("key-setup")
    await waitFor(() => expect(isOpen()).toBe(false))
    expect(await getUserDb(USER).tags.count()).toBe(0)
    expect(screen.queryByTestId("reset-copy-dialog")).toBeNull()
    expect(await readResetCopyView(USER)).toMatchObject({ phase: "ask", rowCount: 1 })

    server.api.setup.mockImplementationOnce(async (input) => {
      server.patch({ ready: true })
      return { generation: input.generation }
    })
    await click("key-setup-start")
    await confirmRecoveryKey()
    await click("key-setup-done-close")
    const dialog = await screen.findByTestId("reset-copy-dialog")
    expect(dialog).toHaveTextContent("この端末に、ほかの端末で消されたデータが残っています。新しい鍵で書き戻しますか")
    expect(screen.queryByTestId("key-dialog-close")).toBeNull()
    await click("reset-copy-restore")
    await waitFor(async () => expect((await readResetCopyView(USER))?.phase).toBe("restore"))
    expect(screen.queryByTestId("reset-copy-dialog")).toBeNull()
  })

  it("開き直したときに世代が変わっていても、端末に残した鍵で読めるので、黙って捨てない", async () => {
    await openDevice()
    cleanup()
    keyVault.clear()
    server.patch({ generation: 2, ready: false, wraps: [] })
    await show("settings")
    await waitFor(async () => expect(await readResetCopyView(USER)).toMatchObject({ phase: "ask", rowCount: 1 }))
    expect(screen.getByTestId("reset-copy")).toHaveTextContent("書き戻しますか")
  })

  it("片づけられなければ、鍵の準備に進ませず、もう一度試せる", async () => {
    await openDevice()
    const put = vi.spyOn(getUserDb(USER).keyStore, "put").mockRejectedValue(new DOMException("full", "QuotaExceededError"))
    await act(async () => server.patch({ generation: 2, ready: false, wraps: [] }))
    await screen.findByTestId("retire-failed")
    expect(screen.queryByTestId("key-setup")).toBeNull()
    expect(await getUserDb(USER).tags.count()).toBe(1)
    put.mockRestore()
    await click("retire-retry")
    await screen.findByTestId("key-setup")
    expect((await readResetCopyView(USER))?.rowCount).toBe(1)
  })
})

describe("設定画面", () => {
  const apply = async () => {
    await waitFor(() => expect(screen.getByTestId("reset-open")).toBeEnabled())
    await click("reset-open")
    type("reset-confirmation", "削除")
    await click("reset-submit")
  }

  it("鍵の開いた端末で申し込むと、端末のデータを写して「作り直しの待ち」と出す", async () => {
    await openDevice()
    await reopen("settings")
    await waitFor(() => expect(isOpen()).toBe(true))
    server.api.requestReset.mockImplementation(async () => {
      server.patch(requested(Date.now() + 7 * DAY))
      return undefined as never
    })
    await apply()
    await waitFor(() => expect(screen.getByTestId("reset-copy")).toHaveTextContent("作り直しの待ち"))
    // 文は写しの準備の間（preparing）から出るので、申し込みの後の保存まで待つ
    await waitFor(async () => expect(await readResetCopyView(USER)).toMatchObject({ phase: "waiting", rowCount: 1 }))
  })

  /** 申し込みのボタンの並びの一番下。初めは「作り直しを申し込む」がある */
  const bottomButton = () => screen.getByTestId("reset-submit").parentElement!.lastElementChild as HTMLButtonElement
  /** 端末に写しを残せないまま申し込む */
  const applyWithoutRoom = async () => {
    await openDevice()
    await reopen("settings")
    await waitFor(() => expect(isOpen()).toBe(true))
    vi.spyOn(getUserDb(USER).keyStore, "put").mockRejectedValue(new DOMException("full", "QuotaExceededError"))
    await apply()
    return screen.findByTestId("reset-submit-without-copy")
  }

  it("写しを残せないときに続けて押しても、同じ場所は「やめる」になり、写しを残さずには申し込まれない（#401）", async () => {
    const withoutCopy = await applyWithoutRoom()
    const cancel = bottomButton()
    expect(cancel).not.toBe(withoutCopy)
    expect(cancel).toHaveTextContent("やめる")
    // Enter の押し続けも「やめる」に届く
    expect(cancel).toHaveFocus()
    // はみ出す画面でも一番下まで送るよう、画面の枠の下の余白と同じ分を空ける（片方だけ変えると、場所がずれる）
    const bottomSpace = "[calc(1.5rem+env(safe-area-inset-bottom))]"
    expect(cancel).toHaveClass(`scroll-mb-${bottomSpace}`)
    expect(screen.getByTestId("reset-request").firstElementChild).toHaveClass(`pb-${bottomSpace}`)

    await act(async () => cancel.click())
    expect(screen.queryByTestId("reset-request")).toBeNull()
    expect(server.api.requestReset).not.toHaveBeenCalled()
  })

  it("写しを残せないまま申し込み直しても、また「やめる」にフォーカスを置く（#401）", async () => {
    await applyWithoutRoom()
    screen.getByTestId("reset-submit").focus()
    await click("reset-submit")
    await screen.findByTestId("reset-submit-without-copy")
    expect(bottomButton()).toHaveTextContent("やめる")
    expect(bottomButton()).toHaveFocus()
    expect(server.api.requestReset).not.toHaveBeenCalled()
  })

  it("写しを残せないときに「写しを残さずに申し込む」を選ぶと、写しなしで申し込む", async () => {
    await applyWithoutRoom()
    await click("reset-submit-without-copy")
    await waitFor(() => expect(screen.queryByTestId("reset-request")).toBeNull())
    expect(server.api.requestReset).toHaveBeenCalledTimes(1)
    expect(await readResetCopyView(USER)).toBeNull()
  })

  it("申し込みが断られたら、写しを残さない", async () => {
    await openDevice()
    await reopen("settings")
    await waitFor(() => expect(isOpen()).toBe(true))
    server.api.requestReset.mockRejectedValue(serverError("E2EE_RESET_COOLDOWN"))
    await apply()
    await screen.findByTestId("e2ee-error")
    expect(await readResetCopyView(USER)).toBeNull()
  })

  it("申し込みが期限切れになっても写しは残り、もう一度申し込める", async () => {
    await openDevice()
    const expired = requested(Date.now() - 8 * DAY)
    server.patch(expired)
    await saveResetCopy(getUserDb(USER), USER, await newValueKey(1))
    await settleResetCopy(getUserDb(USER), server.api)
    await reopen("settings")
    await waitFor(() => expect(screen.getByTestId("reset-copy")).toHaveTextContent("期限を過ぎて無効"))
    expect(screen.getByTestId("reset-open")).toHaveTextContent("もう一度申し込む")
    server.api.requestReset.mockImplementation(async () => {
      server.patch(requested(Date.now() + 7 * DAY))
      return undefined as never
    })
    await apply()
    // 文は申し込みを送る前（preparing）から出るので、先に送信を待つ
    await waitFor(() => expect(server.api.requestReset).toHaveBeenCalledTimes(1))
    await waitFor(async () => expect(await readResetCopyView(USER)).toMatchObject({ phase: "waiting" }))
    await waitFor(() => expect(screen.getByTestId("reset-copy")).toHaveTextContent("作り直しの待ち"))
  })

  it.each([
    ["写しが残っているとき（もう一度申し込む）", true],
    ["写しがないとき", false],
  ])("期限切れの後の申し込みが断られたら、画面を閉じずに理由と再ログインの案内を出す: %s", async (_label, hasCopy) => {
    await openDevice()
    server.patch(requested(Date.now() - 8 * DAY))
    if (hasCopy) {
      await saveResetCopy(getUserDb(USER), USER, await newValueKey(1))
      await settleResetCopy(getUserDb(USER), server.api)
    }
    await reopen("settings")
    await waitFor(() => expect(isOpen()).toBe(true))
    if (hasCopy) await waitFor(() => expect(screen.getByTestId("reset-open")).toHaveTextContent("もう一度申し込む"))

    // 送っている間は写しが「準備中」になる。画面がそれを映してから断る
    let refuse!: (error: Error) => void
    server.api.requestReset.mockImplementation(() => new Promise((_, reject) => (refuse = reject)))
    await apply()
    await waitFor(() => expect(screen.getByTestId("reset-copy")).toHaveTextContent("作り直しの待ち"))
    expect(await readResetCopyView(USER)).toMatchObject({ phase: "preparing" })
    await act(async () => refuse(serverError("SESSION_NOT_FRESH", "FORBIDDEN")))
    expect(await screen.findByTestId("reset-reauth")).toBeInTheDocument()

    server.api.requestReset.mockRejectedValue(serverError("E2EE_RESET_COOLDOWN"))
    await click("reset-submit")
    expect(await screen.findByTestId("e2ee-error")).toHaveTextContent("30 日の間は、新しく申し込めません")
    expect(screen.getByTestId("reset-confirmation")).toHaveValue("削除")
  })

  it("鍵を閉じたままの端末でも、申し込みが取り消されていれば写しを片づける", async () => {
    await openDevice()
    act(() => server.patch(requested(Date.now() + DAY)))
    await saveResetCopy(getUserDb(USER), USER, await newValueKey(1))
    await settleResetCopy(getUserDb(USER), server.api)
    cleanup()
    keyVault.clear()
    await deviceKeyStore.remove(USER)
    server.patch({ resetRequestedAt: null, resetExecuteAfter: null, resetExpiresAt: null })
    await show("gate")
    await waitFor(async () => expect(await readResetCopyView(USER)).toBeNull())
  })
})
