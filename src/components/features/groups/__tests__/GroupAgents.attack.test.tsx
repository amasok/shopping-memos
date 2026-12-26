import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { click, polyfillDialog, server } from "@/components/features/e2ee/__tests__/fakeE2ee"
import { deriveGroupAccessValue, generateGroupKey, type GroupKey } from "@/modules/e2ee/domain/crypto"
import { createDeviceKeys } from "@/test/groupKeyDevice"
import { renderWithQuery, serverError } from "./inviteTestkit"

/** 外部のエージェントの画面を、古い表示・続けて押す・鍵の入れ替えで壊しにいく（#428 の 1.5） */
const GROUP = "0b8f1c1e-0000-4000-8000-000000000001"
const JIRO = "22222222-2222-4222-8222-222222222222"
const MEMBERS = [{ userId: "a", name: "たろう" }]

const state = vi.hoisted(() => ({
  keyring: null as unknown,
  sync: vi.fn(async () => {}),
  counts: new Map<string, number>(),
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
vi.mock("@/contexts/ToastContext", () => ({ useToast: () => ({ showToast: vi.fn() }) }))

import { GroupAgents } from "../GroupAgents"
import { JoinRequests } from "../JoinRequests"

const { get, enable, allow, disable, setDelete } = server.api.groupAgents
const { listRequests } = server.api.groupInvites
const OFF = {
  serverOn: true, encrypted: true, isOwner: true, state: "off", allowedByMe: false, deleteAllowed: false,
  pendingCount: 0, pendingUserIds: [] as string[] | null,
}
const USABLE = { ...OFF, state: "usable", allowedByMe: true }
const ASKED = { ...OFF, isOwner: false, pendingUserIds: null, state: "waiting", pendingCount: 1 }
const viewed = (view: object) => get.mockResolvedValue(view as never)
const show = () => renderWithQuery(<GroupAgents groupId={GROUP} userId="a" members={MEMBERS} />)

let key: GroupKey
const keyringOf = () => ({ withCurrentKey: (_: string, work: (k: GroupKey) => unknown) => work(key) })

beforeAll(polyfillDialog)
beforeEach(() => {
  key = generateGroupKey(GROUP, 1)
  state.keyring = keyringOf()
  state.sync.mockReset().mockResolvedValue(undefined)
  for (const mock of [get, enable, allow, disable, setDelete, listRequests]) mock.mockReset()
  for (const mock of [enable, allow, disable, setDelete]) mock.mockResolvedValue(undefined as never)
})
afterEach(cleanup)

describe("続けて押したとき", () => {
  it("送っている間にもう一度押しても、許可は 1 回しか送らない", async () => {
    let finish = () => {}
    allow.mockImplementation((() => new Promise<void>((resolve) => (finish = resolve))) as never)
    viewed(ASKED)
    show()
    await click("group-agents-allow")
    await click("group-agents-confirm")
    await waitFor(() => expect(allow).toHaveBeenCalled())
    fireEvent.click(screen.getByTestId("group-agents-confirm"))
    fireEvent.click(screen.getByTestId("group-agents-confirm"))
    await act(async () => finish())
    expect(allow).toHaveBeenCalledTimes(1)
  })

  it("削除の許しを消している間は、もう一度押せない", async () => {
    let finish = () => {}
    setDelete.mockImplementation((() => new Promise<void>((resolve) => (finish = resolve))) as never)
    viewed({ ...USABLE, deleteAllowed: true })
    show()
    await click("group-agents-delete")
    expect(screen.getByTestId("group-agents-delete")).toBeDisabled()
    // 実際のブラウザと同じく、押せない入力にはイベントを届けない（fireEvent は届けてしまう）
    act(() => screen.getByTestId("group-agents-delete").click())
    await act(async () => finish())
    expect(setDelete).toHaveBeenCalledTimes(1)
  })
})

describe("古い表示のまま送ったとき", () => {
  it("鍵が替わっていたら、同期してから、新しい鍵の証しで送り直す", async () => {
    const next = generateGroupKey(GROUP, 2)
    state.sync.mockImplementation(async () => void (key = next))
    allow.mockRejectedValueOnce(serverError("E2EE_GROUP_KEY_OUTDATED"))
    viewed(ASKED)
    show()
    await click("group-agents-allow")
    await click("group-agents-confirm")
    await waitFor(() => expect(allow).toHaveBeenCalledTimes(2))
    expect(allow).toHaveBeenLastCalledWith({
      groupId: GROUP,
      keyId: next.keyId,
      accessValue: await deriveGroupAccessValue(next),
    })
  })

  it("ほかの端末でオフになっていた削除の許しを消すと、理由を出して今の状態にする", async () => {
    viewed({ ...USABLE, deleteAllowed: true })
    show()
    await screen.findByTestId("group-agents-delete")
    setDelete.mockRejectedValue(serverError("E2EE_GROUP_AGENTS_OFF", "PRECONDITION_FAILED"))
    viewed(OFF)
    await click("group-agents-delete")
    expect(await screen.findByTestId("group-agents-error")).toHaveTextContent("この設定はオフになっています")
    expect(screen.getByTestId("group-agents-state")).toHaveTextContent("オフ")
    expect(screen.queryByTestId("group-agents-delete")).toBeNull()
  })

  // Scenario: 見せた後にオンになったグループでは許可にならない（承認の前に出る）
  it("同じ画面でオンにした後の承認待ちには、承認するとエージェントが止まることを出す", async () => {
    const jiro = await createDeviceKeys(JIRO)
    let isOn = false
    enable.mockImplementation((async () => void (isOn = true)) as never)
    get.mockImplementation((async () => (isOn ? { ...USABLE } : OFF)) as never)
    listRequests.mockImplementation((async () => [
      {
        userId: JIRO, kind: "join", publicKey: jiro.identity.publicKey, requestedAt: new Date(), name: "じろう",
        email: "jiro@example.com", stopsAgents: isOn,
      },
    ]) as never)
    renderWithQuery(
      <>
        <GroupAgents groupId={GROUP} userId="a" members={MEMBERS} />
        <JoinRequests groupId={GROUP} userId="a" onApproved={() => {}} />
      </>
    )
    await screen.findByTestId("join-request")
    await click("group-agents-toggle")
    await click("group-agents-confirm")
    await waitFor(() => expect(screen.getByTestId("group-agents-state")).toHaveTextContent("使えます"))
    expect(await screen.findByTestId("join-request-stops-agents")).toBeInTheDocument()
  })
})
