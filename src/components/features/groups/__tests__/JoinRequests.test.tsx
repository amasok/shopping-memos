import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { click, polyfillDialog, server } from "@/components/features/e2ee/__tests__/fakeE2ee"
import { confirmationNumber, generateGroupKey, openSealedGroupKey, type GroupKey } from "@/modules/e2ee/domain/crypto"
import { createDeviceKeys, type TestDevice } from "@/test/groupKeyDevice"
import { renderWithQuery, serverError } from "./inviteTestkit"

/** 参加の申し込みの承認と断り（#300 の 2.6） */
const GROUP = "0b8f1c1e-0000-4000-8000-000000000001"
const JIRO = "22222222-2222-4222-8222-222222222222"

const state = vi.hoisted(() => ({
  counts: new Map<string, number>(), keyring: null as unknown, sync: vi.fn(async () => {}), toast: vi.fn(),
}))
vi.mock("@/components/features/e2ee/useE2eeApi", async (importOriginal) => {
  const fake = await import("@/components/features/e2ee/__tests__/fakeE2ee")
  return {
    ...(await importOriginal<typeof import("@/components/features/e2ee/useE2eeApi")>()),
    useE2eeApi: () => fake.server.api,
  }
})
vi.mock("@/contexts/SyncContext", () => ({
  useSync: () => ({ sync: state.sync, groupKeyring: state.keyring, requestCounts: state.counts }),
}))
vi.mock("@/contexts/ToastContext", () => ({ useToast: () => ({ showToast: state.toast }) }))

import { JoinRequests } from "../JoinRequests"

const { listRequests, approve, reject } = server.api.groupInvites
let jiro: TestDevice
let key: GroupKey
const onApproved = vi.fn()

const request = (over = {}) => ({
  userId: JIRO, kind: "join", publicKey: jiro.identity.publicKey, requestedAt: new Date(), name: "じろう",
  email: "jiro@example.com", ...over,
})
const requested = (...requests: ReturnType<typeof request>[]) => listRequests.mockResolvedValue(requests as never)
const show = () => renderWithQuery(<JoinRequests groupId={GROUP} userId="owner" onApproved={onApproved} />)
const numberOf = (device: TestDevice) => confirmationNumber(JIRO, device.identity.publicKey)

beforeAll(polyfillDialog)
beforeEach(async () => {
  jiro = await createDeviceKeys(JIRO)
  key = generateGroupKey(GROUP, 1)
  state.counts = new Map()
  state.keyring = { withCurrentKey: (_: string, work: (k: GroupKey) => unknown) => work(key) }
  state.sync.mockClear()
  state.toast.mockReset()
  onApproved.mockReset()
  listRequests.mockReset()
  approve.mockReset().mockImplementation((async () => void requested()) as never)
  reject.mockReset().mockImplementation((async () => void requested()) as never)
})
afterEach(cleanup)

describe("JoinRequests", () => {
  it("申し込みがなければ何も出さない", async () => {
    requested()
    const { container } = show()
    await waitFor(() => expect(listRequests).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })

  it("鍵の渡し直しは、メンバーからの申し込みと分かるように出し、承認すると鍵を渡す", async () => {
    requested(request({ kind: "rekey" }))
    show()
    expect(await screen.findByTestId("join-request")).toHaveTextContent("鍵を渡してほしいと申し込んでいます")
    expect(screen.getByTestId("join-request")).toHaveTextContent("本人が申し込んだのか、確かめてから承認してください")
    expect(screen.getByTestId("confirmation-number")).toHaveTextContent(await numberOf(jiro))
    await click("join-request-approve")
    await waitFor(() => expect(screen.queryByTestId("join-request")).toBeNull())
    const input = approve.mock.calls[0][0]
    expect((await openSealedGroupKey(jiro.identity, JIRO, key, input.sealed)).raw).toEqual(key.raw)
    expect(state.toast).toHaveBeenCalledWith({ message: "じろうさんに鍵を渡しました" })
  })

  // Scenario: 見せた後にオンになったグループでは許可にならない（#428）
  it.each([true, false])("承認するとエージェントが止まるなら、承認の前に知らせる（%s）", async (stopsAgents) => {
    requested(request({ stopsAgents }))
    show()
    expect(await screen.findByTestId("join-request-approve")).toBeInTheDocument()
    const text = "承認すると、この人が許可するまで、エージェントからは使えなくなります"
    expect(screen.queryAllByText(text)).toHaveLength(stopsAgents ? 1 : 0)
  })

  it("鍵の渡し直しを断るときは、もう一度申し込めることを知らせる", async () => {
    requested(request({ kind: "rekey" }))
    show()
    await click("join-request-reject")
    expect(screen.getByText(/もう一度申し込めます/)).toBeInTheDocument()
    expect(screen.queryByText(/招待も取り消されます/)).toBeNull()
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "断る" })))
    expect(reject).toHaveBeenCalledWith({ groupId: GROUP, userId: JIRO })
  })

  it("表示名・アドレス・確認番号を出し、承認すると申し込みの公開鍵で包んだ鍵を送る", async () => {
    requested(request())
    show()
    expect(await screen.findByText("じろう")).toBeInTheDocument()
    expect(screen.getByText("jiro@example.com")).toBeInTheDocument()
    expect(screen.getByTestId("confirmation-number")).toHaveTextContent(await numberOf(jiro))
    await click("join-request-approve")
    await waitFor(() => expect(screen.queryByTestId("join-request")).toBeNull())
    const input = approve.mock.calls[0][0]
    expect(input).toMatchObject({ groupId: GROUP, keyId: key.keyId, userId: JIRO, publicKey: jiro.identity.publicKey })
    const opened = await openSealedGroupKey(jiro.identity, JIRO, key, input.sealed)
    expect(opened.raw).toEqual(key.raw)
    expect(state.toast).toHaveBeenCalledWith({ message: "じろうさんが参加しました" })
    expect(onApproved).toHaveBeenCalled()
  })

  it("見ている間に公開鍵が替わったら、番号が変わったことを出し続ける", async () => {
    requested(request())
    const { client } = show()
    const first = await numberOf(jiro)
    await waitFor(() => expect(screen.getByTestId("confirmation-number")).toHaveTextContent(first))
    expect(screen.queryByTestId("join-request-changed")).toBeNull()
    const other = await createDeviceKeys(JIRO)
    requested(request({ publicKey: other.identity.publicKey }))
    await act(() => client.invalidateQueries())
    const second = await numberOf(other)
    await waitFor(() => expect(screen.getByTestId("confirmation-number")).toHaveTextContent(second))
    expect(screen.getByRole("alert")).toHaveTextContent("確認番号が変わりました。もう一度確かめてください")
    await act(() => client.invalidateQueries())
    expect(screen.getByTestId("join-request-changed")).toBeInTheDocument()
  })

  it("使えない公開鍵の申し込みは承認できず、ほかの人の申し込みは止めない", async () => {
    requested(request({ userId: "33333333-3333-4333-8333-333333333333", publicKey: "AAAA", name: "さぶろう" }), request())
    show()
    await screen.findByText("さぶろう")
    const [broken, usable] = screen.getAllByTestId("join-request-approve")
    expect(broken).toBeDisabled()
    expect(usable).toBeEnabled()
  })

  it("鍵の入れ替えを待っているときは、同期してから 1 回だけやり直す", async () => {
    requested(request())
    show()
    await screen.findByTestId("join-request")
    approve.mockRejectedValueOnce(serverError("E2EE_GROUP_KEY_OUTDATED"))
    state.sync.mockImplementationOnce(async () => void (key = generateGroupKey(GROUP, 2)))
    await click("join-request-approve")
    await waitFor(() => expect(screen.queryByTestId("join-request")).toBeNull())
    expect(approve).toHaveBeenCalledTimes(2)
    expect(approve.mock.calls[1][0].keyId).toBe(key.keyId)

    approve.mockReset().mockRejectedValue(serverError("E2EE_GROUP_KEY_OUTDATED"))
    requested(request())
    cleanup()
    show()
    await click("join-request-approve")
    expect(await screen.findByRole("alert")).toHaveTextContent("鍵を入れ替えています")
    expect(approve).toHaveBeenCalledTimes(2)
  })

  it("鍵待ちのオーナーは、鍵がまだ届いていないと知らされる", async () => {
    state.keyring = { withCurrentKey: async () => null }
    requested(request())
    show()
    await click("join-request-approve")
    expect(await screen.findByRole("alert")).toHaveTextContent("このグループの鍵がまだ届いていない")
    expect(approve).not.toHaveBeenCalled()
  })

  it("応答が届かなくても、申し込みがなくなっていればエラーにしない", async () => {
    requested(request())
    show()
    approve.mockImplementation((async () => {
      requested()
      throw new Error("network")
    }) as never)
    await click("join-request-approve")
    await waitFor(() => expect(screen.queryByTestId("join-request")).toBeNull())
    expect(screen.queryByRole("alert")).toBeNull()
    expect(onApproved).toHaveBeenCalled()
  })

  it("申し込みがもうなければ、理由を出す", async () => {
    requested(request())
    show()
    approve.mockImplementation((async () => {
      requested()
      throw serverError("E2EE_GROUP_REQUEST_NOT_FOUND")
    }) as never)
    await click("join-request-approve")
    expect(await screen.findByRole("alert")).toHaveTextContent("この申し込みはなくなりました")
  })

  it("断るときは確かめてから送る", async () => {
    requested(request())
    show()
    await click("join-request-reject")
    expect(reject).not.toHaveBeenCalled()
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "断る" })))
    expect(reject).toHaveBeenCalledWith({ groupId: GROUP, userId: JIRO })
    await waitFor(() => expect(screen.queryByTestId("join-request")).toBeNull())
  })

  it("申し込みがあるのに読めなかったら、通信できなかったと知らせる", async () => {
    listRequests.mockRejectedValue(new Error("network"))
    state.counts = new Map([[GROUP, 1]])
    show()
    expect(await screen.findByRole("alert")).toHaveTextContent("通信できませんでした")
  })

  it("同期で件数が増えたら、開いたまま申し込みを出す", async () => {
    requested()
    const { rerender } = show()
    await waitFor(() => expect(listRequests).toHaveBeenCalledTimes(1))
    requested(request())
    state.counts = new Map([[GROUP, 1]])
    rerender(<JoinRequests groupId={GROUP} userId="owner" onApproved={onApproved} />)
    expect(await screen.findByText("じろう")).toBeInTheDocument()
  })
})
