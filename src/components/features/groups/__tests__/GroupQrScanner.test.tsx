import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { click, server } from "@/components/features/e2ee/__tests__/fakeE2ee"
import type { QrCameraHandlers } from "@/lib/qr/qrCamera"
import { formatQrInvite, generateGroupKey, generateQrSecret, wrapForQr, type GroupKey } from "@/modules/e2ee/domain/crypto"
import { createDeviceKeys, type TestDevice } from "@/test/groupKeyDevice"
import { renderWithQuery, serverError } from "./inviteTestkit"

/** QR コードを読んで参加する画面（#300 の 2.6）。カメラの扱いは qrCamera.test.ts で確かめる */
const USER = "11111111-1111-4111-8111-111111111111"
const GROUP = "0b8f1c1e-0000-4000-8000-000000000001"

const state = vi.hoisted(() => ({
  keyring: null as unknown,
  sync: vi.fn(async () => {}),
  ownKey: null as unknown,
  camera: null as unknown,
  stop: vi.fn(),
  prepare: () => {},
}))
vi.mock("@/lib/qr/qrCamera", () => ({
  startQrCamera: (_: unknown, handlers: unknown) => {
    state.camera = handlers
    return state.stop
  },
}))
vi.mock("@/modules/e2ee/infrastructure/deviceKeys", () => ({ deviceKeys: { currentKey: () => state.ownKey } }))
vi.mock("@/components/features/e2ee/useE2eeApi", async (importOriginal) => {
  const fake = await import("@/components/features/e2ee/__tests__/fakeE2ee")
  return {
    ...(await importOriginal<typeof import("@/components/features/e2ee/useE2eeApi")>()),
    useE2eeApi: () => fake.server.api,
  }
})
vi.mock("@/contexts/SyncContext", () => ({ useSync: () => ({ sync: state.sync, groupKeyring: state.keyring }) }))
vi.mock("../GroupEncryptionSetup", () => ({
  GroupEncryptionSetup: ({ onPrepared }: { onPrepared: () => void }) => {
    state.prepare = onPrepared
    return (
      <dialog open>
        <p>準備の部品</p>
      </dialog>
    )
  },
}))

import { BottomSheet } from "@/components/ui"
import { ToastProvider } from "@/contexts/ToastContext"
import { GroupQrScanner } from "../GroupQrScanner"

const { openQr, joinByQr } = server.api.groupInvites
let device: TestDevice
let key: GroupKey
let text: string
let holdsKey: boolean
let isMember: boolean
let identity: TestDevice["identity"] | null
const onJoined = vi.fn()
const onClose = vi.fn()
const show = () => renderWithQuery(<GroupQrScanner userId={USER} onJoined={onJoined} onClose={onClose} />)
const camera = () => state.camera as QrCameraHandlers
const read = async (value: string) => {
  let isUsed = false
  // 映像が出てから、カメラを使い始めるまで待つ
  await waitFor(() => expect(state.camera).not.toBeNull())
  await act(async () => void (isUsed = camera().onText(value)))
  return isUsed
}

beforeEach(async () => {
  device = await createDeviceKeys(USER)
  identity = device.identity
  key = generateGroupKey(GROUP, 1)
  holdsKey = false
  isMember = false
  state.camera = null
  state.stop.mockReset()
  state.sync.mockReset().mockResolvedValue(undefined)
  state.ownKey = { version: 1, key: device.dataKey }
  state.keyring = {
    openOwnIdentity: async () => identity,
    getView: () => ({ currentKey: () => (holdsKey ? {} : null), isMember: () => isMember }),
  }
  onJoined.mockReset()
  onClose.mockReset()
  const secret = generateQrSecret()
  text = formatQrInvite(secret)
  const wrapped = await wrapForQr(secret, key)
  openQr.mockReset().mockResolvedValue({
    groupId: GROUP, name: "家族", keyId: key.keyId, wrapped,
    chain: [{ keyId: key.keyId, version: 1, previousWrapped: null }],
  } as never)
  joinByQr.mockReset().mockResolvedValue({ groupId: GROUP } as never)
})
afterEach(cleanup)

describe("GroupQrScanner", () => {
  // Scenario: QR コードを読むと承認なしで参加できる
  it("読むとグループの名前を出し、「参加する」で参加して同期する", async () => {
    show()
    await screen.findByLabelText("カメラの映像")
    expect(await read(text)).toBe(true)
    // フォーカスは見出しが出た後に移る
    const heading = await screen.findByRole("heading", { name: "「家族」に参加しますか？" })
    await waitFor(() => expect(heading).toHaveFocus())
    expect(state.stop).toHaveBeenCalled()
    expect(joinByQr).not.toHaveBeenCalled()
    await click("qr-join")
    await waitFor(() => expect(onJoined).toHaveBeenCalledWith("家族", false))
    expect(state.sync).toHaveBeenCalled()
  })

  it("前からメンバーのグループなら、参加ではなく鍵を受け取ると出す", async () => {
    isMember = true
    renderWithQuery(<GroupQrScanner userId={USER} purpose="rekey" onJoined={onJoined} onClose={onClose} />)
    await screen.findByLabelText("カメラの映像")
    expect(screen.getByRole("status")).toHaveTextContent("鍵を持っているメンバーの画面の QR コードを写してください")
    await read(text)
    const heading = await screen.findByRole("heading", { name: "「家族」の鍵を受け取りますか？" })
    await waitFor(() => expect(heading).toHaveFocus())
    expect(screen.getByTestId("qr-join")).toHaveTextContent("受け取る")
    await click("qr-join")
    await waitFor(() => expect(onJoined).toHaveBeenCalledWith("家族", true))
  })

  // Scenario: 参加する前に見せて、参加で許可になる / メンバーが QR を読み直しても許可は変わらない（#428）
  it.each([
    ["初めて参加する人", false, true],
    ["前からのメンバー", true, undefined],
  ])("外部のエージェントを使うグループの説明と印（%s）", async (_label, wasMember, mark) => {
    isMember = wasMember
    openQr.mockResolvedValue({ ...((await openQr({ lookupValue: "" })) as object), agentsOn: true } as never)
    show()
    await screen.findByLabelText("カメラの映像")
    await read(text)
    expect(await screen.findByTestId("qr-join")).toBeInTheDocument()
    expect(screen.queryAllByTestId("qr-join-agents")).toHaveLength(wasMember ? 0 : 1)
    await click("qr-join")
    await waitFor(() => expect(joinByQr).toHaveBeenCalled())
    expect(joinByQr.mock.calls[0][0].agentsAcknowledged).toBe(mark)
  })

  it("鍵を受け取るときにカメラを使えなければ、申し込みを案内する", async () => {
    renderWithQuery(<GroupQrScanner userId={USER} purpose="rekey" onJoined={onJoined} onClose={onClose} />)
    await screen.findByLabelText("カメラの映像")
    await waitFor(() => expect(state.camera).not.toBeNull())
    act(() => camera().onUnavailable())
    expect(screen.getByRole("alert")).toHaveTextContent("「鍵を渡してもらう」で申し込んでください")
  })

  // Scenario: カメラを使えないときはメールの招待を案内する
  it("カメラを使えないときは、メールの招待を案内する", async () => {
    show()
    await screen.findByLabelText("カメラの映像")
    await waitFor(() => expect(state.camera).not.toBeNull())
    act(() => camera().onUnavailable())
    expect(screen.getByRole("alert")).toHaveTextContent("カメラを使えません。オーナーにメールで招待してもらってください")
  })

  it.each(["https://example.com/", "shopping-memos-join:1:短い", "shopping-memos-join:2:AAAA", ""])(
    "このアプリの招待でない文字列（%s）は使わず、読み続ける",
    async (other) => {
      show()
      await screen.findByLabelText("カメラの映像")
      expect(await read(other)).toBe(false)
      expect(screen.getByRole("status")).toHaveTextContent("グループの QR コードではありません")
      expect(openQr).not.toHaveBeenCalled()
    }
  )

  // Scenario: 期限の切れた QR では参加できない
  it("使えない QR なら同じ文で断り、もう一度読み取れる", async () => {
    openQr.mockRejectedValue(serverError("E2EE_GROUP_QR_INVALID"))
    show()
    await screen.findByLabelText("カメラの映像")
    await read(text)
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "この QR コードは使えません。新しい QR コードを表示してもらってください"
    )
    await click("qr-scan-again")
    expect(await screen.findByLabelText("カメラの映像")).toBeInTheDocument()
  })

  // Scenario: 準備がまだの人は参加の前に準備を求められる
  it("公開鍵の準備がまだなら、カメラを開く前に求め、済んだら読み取りに進む", async () => {
    identity = null
    show()
    expect(await screen.findByText("準備の部品")).toBeInTheDocument()
    expect(state.camera).toBeNull()
    identity = device.identity
    await act(async () => state.prepare())
    expect(await screen.findByLabelText("カメラの映像")).toBeInTheDocument()
  })

  it("参加の応答が届かなくても、鍵が届いていれば参加できたことにする", async () => {
    joinByQr.mockRejectedValue(new Error("network"))
    state.sync.mockImplementation(async () => void (holdsKey = true))
    show()
    await screen.findByLabelText("カメラの映像")
    await read(text)
    await click("qr-join")
    await waitFor(() => expect(onJoined).toHaveBeenCalledWith("家族", false))
  })

  // Scenario: グループへの参加の失敗はシートの中に出す
  it("参加できなければ、トーストではなくその場に理由を出し、もう一度押せる", async () => {
    joinByQr.mockRejectedValueOnce(new Error("network"))
    renderWithQuery(
      <ToastProvider>
        <GroupQrScanner userId={USER} onJoined={onJoined} onClose={onClose} />
      </ToastProvider>
    )
    await screen.findByLabelText("カメラの映像")
    await read(text)
    await click("qr-join")
    expect(await screen.findByRole("alert")).toHaveTextContent("通信できませんでした")
    expect(screen.queryByTestId("toast")).toBeNull()
    expect(onJoined).not.toHaveBeenCalled()
    await click("qr-join")
    await waitFor(() => expect(onJoined).toHaveBeenCalled())
  })

  it("参加している間に閉じても参加を知らせ、開き直したシートは閉じない", async () => {
    let finish: () => void = () => {}
    joinByQr.mockImplementation((() => new Promise<void>((resolve) => (finish = resolve))) as never)
    const { unmount } = show()
    await screen.findByLabelText("カメラの映像")
    await read(text)
    await click("qr-join")
    await waitFor(() => expect(joinByQr).toHaveBeenCalled())
    unmount()
    await act(async () => finish())
    await waitFor(() => expect(onJoined).toHaveBeenCalledWith("家族", false))
    expect(onClose).not.toHaveBeenCalled()
  })

  it("鍵束の用意がまだなら待ち、できたら読み取りに進む", async () => {
    const keyring = state.keyring
    state.keyring = undefined
    const { rerender } = show()
    expect(await screen.findByText("準備しています...")).toBeInTheDocument()
    expect(screen.queryByText("準備の部品")).toBeNull()
    state.keyring = keyring
    rerender(<GroupQrScanner userId={USER} onJoined={onJoined} onClose={onClose} />)
    expect(await screen.findByLabelText("カメラの映像")).toBeInTheDocument()
  })

  it("開くと見出しにフォーカスを移し、準備の画面の Esc は後ろのシートに届かない", async () => {
    identity = null
    const closeSheet = vi.fn()
    renderWithQuery(
      <BottomSheet isOpen onClose={closeSheet}>
        <GroupQrScanner userId={USER} onJoined={onJoined} onClose={onClose} />
      </BottomSheet>
    )
    expect(screen.getByRole("heading", { name: "QR コードを読み取る" })).toHaveFocus()
    // 準備の画面（KeyDialog）は、開いている <dialog>
    fireEvent.keyDown(await screen.findByText("準備の部品"), { key: "Escape" })
    expect(closeSheet).not.toHaveBeenCalled()
  })

  it("閉じるとカメラを止める", async () => {
    const { unmount } = show()
    await screen.findByLabelText("カメラの映像")
    unmount()
    expect(state.stop).toHaveBeenCalled()
  })
})
