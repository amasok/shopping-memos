import { act, cleanup, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { click, server } from "@/components/features/e2ee/__tests__/fakeE2ee"
import { generateGroupKey, type GroupKey } from "@/modules/e2ee/domain/crypto"
import { renderWithQuery, serverError } from "./inviteTestkit"

/** QR コードの表示（#300 の 2.6） */
const GROUP = "0b8f1c1e-0000-4000-8000-000000000001"
const state = vi.hoisted(() => ({ keyring: null as unknown, sync: vi.fn(async () => {}) }))
vi.mock("@/components/features/e2ee/useE2eeApi", async (importOriginal) => {
  const fake = await import("@/components/features/e2ee/__tests__/fakeE2ee")
  return {
    ...(await importOriginal<typeof import("@/components/features/e2ee/useE2eeApi")>()),
    useE2eeApi: () => fake.server.api,
  }
})
vi.mock("@/contexts/SyncContext", () => ({
  // 描画のたびに別の値を返しても、作り直さない
  useSync: () => ({ sync: () => state.sync(), groupKeyring: state.keyring }),
}))

import { GroupQrCode } from "../GroupQrCode"

const { createQr, closeQr } = server.api.groupInvites
let key: GroupKey
const onClose = vi.fn()
const view = <GroupQrCode groupId={GROUP} userId="owner" onClose={onClose} />

beforeEach(() => {
  key = generateGroupKey(GROUP, 1)
  state.keyring = { withCurrentKey: (_: string, work: (k: GroupKey) => unknown) => work(key) }
  state.sync.mockReset().mockResolvedValue(undefined)
  onClose.mockReset()
  let count = 0
  createQr.mockReset().mockImplementation((async () => ({ id: `qr-${++count}`, expiresAt: new Date() })) as never)
  closeQr.mockReset().mockResolvedValue(undefined as never)
})
afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

describe("GroupQrCode", () => {
  it("QR コードと注意を出し、描き直しても作り直さず、閉じると無効にする", async () => {
    const { rerender, unmount, container } = renderWithQuery(view)
    expect(await screen.findByRole("img", { name: "グループに参加するための QR コード" })).toBeInTheDocument()
    expect(screen.getByText("まわりの人に見せないでください")).toBeInTheDocument()
    // 秘密の入った文字列は、図のほかに出さない
    expect(container.innerHTML).not.toContain("shopping-memos-join")
    rerender(<GroupQrCode groupId={GROUP} userId="owner" onClose={onClose} />)
    expect(createQr).toHaveBeenCalledTimes(1)
    expect(closeQr).not.toHaveBeenCalled()
    unmount()
    expect(closeQr).toHaveBeenCalledWith({ groupId: GROUP, qrId: "qr-1" })
  })

  it("鍵を渡す QR コードは、オーナーのものだけ、メンバーでない人も参加できると知らせる", async () => {
    const warning = /メンバーでない人が読むと、承認なしでグループに参加します/
    renderWithQuery(<GroupQrCode groupId={GROUP} userId="owner" purpose="rekey" isOwner onClose={onClose} />)
    await screen.findByTestId("group-qr-code")
    expect(screen.getByText(warning)).toBeInTheDocument()
    cleanup()
    renderWithQuery(<GroupQrCode groupId={GROUP} userId="member" purpose="rekey" onClose={onClose} />)
    await screen.findByTestId("group-qr-code")
    expect(screen.queryByText(warning)).toBeNull()
  })

  it("作っている間に閉じても、できた QR を無効にする", async () => {
    let finish: (value: unknown) => void = () => {}
    createQr.mockImplementation((() => new Promise((resolve) => (finish = resolve))) as never)
    const { unmount } = renderWithQuery(view)
    await waitFor(() => expect(createQr).toHaveBeenCalled())
    unmount()
    await act(async () => finish({ id: "qr-late" }))
    await waitFor(() => expect(closeQr).toHaveBeenCalledWith({ groupId: GROUP, qrId: "qr-late" }))
  })

  it("10 分たつと図を外し、もう一度表示すると新しい QR を作る", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    renderWithQuery(view)
    await screen.findByTestId("group-qr-code")
    await act(() => vi.advanceTimersByTimeAsync(10 * 60 * 1000))
    expect(screen.queryByTestId("group-qr-code")).toBeNull()
    expect(screen.getByRole("alert")).toHaveTextContent("この QR コードは使えなくなりました")
    await click("group-qr-retry")
    expect(await screen.findByTestId("group-qr-code")).toBeInTheDocument()
    expect(createQr).toHaveBeenCalledTimes(2)
  })

  it("鍵の入れ替えを待っているときは、同期してから 1 回だけやり直し、できなければ知らせる", async () => {
    createQr.mockRejectedValueOnce(serverError("E2EE_GROUP_KEY_OUTDATED"))
    renderWithQuery(view)
    expect(await screen.findByTestId("group-qr-code")).toBeInTheDocument()
    expect(state.sync).toHaveBeenCalledTimes(1)

    cleanup()
    createQr.mockReset().mockRejectedValue(serverError("E2EE_GROUP_KEY_OUTDATED"))
    renderWithQuery(view)
    expect(await screen.findByRole("alert")).toHaveTextContent("鍵を入れ替えています")
    expect(createQr).toHaveBeenCalledTimes(2)
  })
})
