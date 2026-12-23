import { act, cleanup, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { click, server } from "@/components/features/e2ee/__tests__/fakeE2ee"
import { JOIN_REQUEST_TTL_MS } from "@/modules/e2ee/domain/groupInvite"
import { confirmationNumber } from "@/modules/e2ee/domain/crypto"
import { createDeviceKeys, type TestDevice } from "@/test/groupKeyDevice"
import { renderWithQuery, serverError } from "./inviteTestkit"

/** 鍵待ちの表示と「鍵を渡してもらう」（#300 の 2.7。design.md の D6） */
const USER = "11111111-1111-4111-8111-111111111111"
const GROUP = "0b8f1c1e-0000-4000-8000-000000000001"

const state = vi.hoisted(() => ({
  view: null as unknown, keyring: null as unknown, isSyncing: false, sync: vi.fn(async () => {}), toast: vi.fn(),
}))
vi.mock("@/components/features/e2ee/useE2eeApi", async (importOriginal) => {
  const fake = await import("@/components/features/e2ee/__tests__/fakeE2ee")
  return {
    ...(await importOriginal<typeof import("@/components/features/e2ee/useE2eeApi")>()),
    useE2eeApi: () => fake.server.api,
  }
})
vi.mock("@/contexts/SyncContext", () => ({
  useSync: () => ({ sync: state.sync, isSyncing: state.isSyncing, groupKeys: state.view, groupKeyring: state.keyring }),
}))
vi.mock("@/contexts/ToastContext", () => ({ useToast: () => ({ showToast: state.toast }) }))
vi.mock("../GroupQrScanner", () => ({
  GroupQrScanner: ({ purpose, onJoined, onClose }: { purpose: string; onJoined: (n: string, m: boolean) => void; onClose: () => void }) => (
    <button
      type="button"
      onClick={() => {
        onJoined("家族", true)
        onClose()
      }}
    >
      {`読み取りの部品 ${purpose}`}
    </button>
  ),
}))

import { GroupKeyWaiting } from "../GroupKeyWaiting"

const { requestRekey } = server.api.groupInvites
let device: TestDevice
let identity: TestDevice["identity"] | null
let requestedAt: number | null
const onReceived = vi.fn()
const ui = (props = {}) => <GroupKeyWaiting groupId={GROUP} userId={USER} onReceived={onReceived} {...props} />
const viewOf = (over: Record<string, unknown> = {}) => ({
  isReady: () => true, isMember: () => true, isPlain: () => false, currentKey: () => null, ...over,
})

beforeEach(async () => {
  device = await createDeviceKeys(USER)
  identity = device.identity
  requestedAt = null
  state.view = viewOf()
  state.isSyncing = false
  state.sync.mockReset().mockResolvedValue(undefined)
  state.toast.mockReset()
  onReceived.mockReset()
  state.keyring = {
    openOwnIdentity: async () => identity,
    noteRekeyRequest: vi.fn(async () => {}),
    settleRekeyRequest: vi.fn(async (_: string, isAccepted: boolean) => {
      if (isAccepted) requestedAt = Date.now()
    }),
    rekeyRequestedAt: async () => requestedAt,
  }
  requestRekey.mockReset().mockResolvedValue(undefined as never)
})
afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

describe("GroupKeyWaiting", () => {
  it("鍵がないことを知らせ、申し込むと、承認を待っていることと確認番号を出す", async () => {
    renderWithQuery(ui())
    expect(screen.getByRole("heading", { name: "このグループの鍵を待っています" })).toBeInTheDocument()
    expect(screen.getByTestId("rekey-request")).toHaveTextContent("鍵を渡してもらう")
    await click("rekey-request")
    expect(await screen.findByTestId("rekey-requested")).toHaveTextContent("申し込みました。ほかのメンバーの承認を待っています")
    expect(screen.getByTestId("confirmation-number")).toHaveTextContent(
      await confirmationNumber(USER, device.identity.publicKey)
    )
    expect(requestRekey).toHaveBeenCalledWith({
      groupId: GROUP, identityProof: device.identity.proof, publicKey: device.identity.publicKey,
    })
    expect(screen.getByRole("heading")).toHaveFocus()
    // 断られても分からないので、いつでも申し込み直せる
    expect(screen.getByTestId("rekey-request")).toHaveTextContent("もう一度申し込む")
    await click("rekey-request")
    expect(requestRekey).toHaveBeenCalledTimes(2)
  })

  it.each([
    ["鍵を持っている", { currentKey: () => ({}) }],
    ["自分の鍵が閉じている", { isReady: () => false }],
    ["平文のグループ", { isPlain: () => true }],
    ["もうメンバーでない", { isMember: () => false }],
  ])("%s なら何も出さない", (_, over) => {
    state.view = viewOf(over)
    const { container } = renderWithQuery(ui())
    expect(container).toBeEmptyDOMElement()
  })

  it("鍵束の用意がまだなら何も出さない", () => {
    state.view = null
    expect(renderWithQuery(ui()).container).toBeEmptyDOMElement()
  })

  it("切り替えを知った同期の途中では出さず、終わっても鍵がなければ出す", () => {
    state.isSyncing = true
    const { container, rerender } = renderWithQuery(ui())
    expect(container).toBeEmptyDOMElement()
    state.isSyncing = false
    rerender(ui())
    expect(screen.getByTestId("group-key-waiting")).toBeInTheDocument()
    // 出した後は、次の同期の間も消さない
    state.isSyncing = true
    rerender(ui())
    expect(screen.getByTestId("group-key-waiting")).toBeInTheDocument()
    state.view = viewOf({ currentKey: () => ({}) })
    rerender(ui())
    expect(screen.queryByTestId("group-key-waiting")).toBeNull()
  })

  it("申し込みの期限が過ぎたら、申し込んでいないものとして出す", async () => {
    requestedAt = Date.now() - JOIN_REQUEST_TTL_MS
    renderWithQuery(ui())
    await act(async () => {})
    expect(screen.queryByTestId("rekey-requested")).toBeNull()
    expect(screen.getByTestId("rekey-request")).toHaveTextContent("鍵を渡してもらう")
  })

  it("承認を待っている間は、鍵が届いたかを確かめ続ける。申し込んでいなければ確かめない", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { unmount } = renderWithQuery(ui())
    await act(() => vi.advanceTimersByTimeAsync(31_000))
    expect(state.sync).not.toHaveBeenCalled()
    unmount()
    requestedAt = Date.now()
    renderWithQuery(ui())
    await screen.findByTestId("rekey-requested")
    await act(() => vi.advanceTimersByTimeAsync(31_000))
    expect(state.sync).toHaveBeenCalledTimes(2)
  })

  it("公開鍵の準備がまだなら、準備を求める", async () => {
    identity = null
    renderWithQuery(ui())
    await click("rekey-request")
    expect(await screen.findByRole("alert")).toHaveTextContent("先に、グループの暗号化の準備をしてください")
    expect(requestRekey).not.toHaveBeenCalled()
  })

  it("送れなければ理由を出し、もう一度押せる", async () => {
    requestRekey.mockRejectedValueOnce(serverError("E2EE_GROUP_NOT_MEMBER", "FORBIDDEN"))
    renderWithQuery(ui())
    await click("rekey-request")
    expect(await screen.findByRole("alert")).toHaveTextContent("このグループのメンバーではありません")
    await click("rekey-request")
    expect(await screen.findByTestId("rekey-requested")).toBeInTheDocument()
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("オフラインなら押せない", () => {
    renderWithQuery(ui({ disabled: true }))
    expect(screen.getByTestId("rekey-request")).toBeDisabled()
    expect(screen.getByTestId("rekey-scan")).toBeDisabled()
  })

  it("鍵を持つメンバーの QR コードを読んで受け取れる", async () => {
    renderWithQuery(ui())
    await click("rekey-scan")
    const scanner = await screen.findByText("読み取りの部品 rekey")
    await act(async () => scanner.click())
    expect(state.toast).toHaveBeenCalledWith({ message: "「家族」の鍵を受け取りました" })
    await waitFor(() => expect(onReceived).toHaveBeenCalled())
    expect(screen.queryByText("読み取りの部品 rekey")).toBeNull()
  })
})
