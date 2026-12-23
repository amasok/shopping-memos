import { act, cleanup, fireEvent, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { click, server } from "@/components/features/e2ee/__tests__/fakeE2ee"
import { createDeviceKeys, type TestDevice } from "@/test/groupKeyDevice"
import { renderWithQuery } from "./inviteTestkit"

/** 渡し直しの申し込みを、連打・遅い応答・途中で閉じる・通信の失敗で壊しにいく（#300 の 2.7） */
const USER = "11111111-1111-4111-8111-111111111111"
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
  useSync: () => ({
    sync: state.sync,
    isSyncing: false,
    groupKeys: { isReady: () => true, isMember: () => true, isPlain: () => false, currentKey: () => null },
    groupKeyring: state.keyring,
  }),
}))
vi.mock("@/contexts/ToastContext", () => ({ useToast: () => ({ showToast: vi.fn() }) }))

import { GroupKeyWaiting } from "../GroupKeyWaiting"

const { requestRekey } = server.api.groupInvites
let device: TestDevice
let requestedAt: number | null
const settle = vi.fn(async (_: string, isAccepted: boolean) => {
  if (isAccepted) requestedAt = Date.now()
})
const ui = () => <GroupKeyWaiting groupId={GROUP} userId={USER} onReceived={vi.fn()} />

beforeEach(async () => {
  device = await createDeviceKeys(USER)
  requestedAt = null
  settle.mockClear()
  state.sync.mockClear()
  state.keyring = {
    openOwnIdentity: async () => device.identity,
    noteRekeyRequest: async () => {},
    settleRekeyRequest: settle,
    rekeyRequestedAt: async () => requestedAt,
  }
  requestRekey.mockReset().mockResolvedValue(undefined as never)
})
afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

describe("GroupKeyWaiting（壊しにいく側）", () => {
  it("応答が遅い間は押せず、続けて押しても申し込みは 1 回だけ送る", async () => {
    requestRekey.mockReturnValue(new Promise(() => {}) as never)
    renderWithQuery(ui())
    await click("rekey-request")
    const button = screen.getByTestId("rekey-request")
    expect(button).toBeDisabled()
    expect(button).toHaveTextContent("送信中...")
    await act(async () => {
      fireEvent.click(button)
      fireEvent.click(button)
    })
    expect(requestRekey).toHaveBeenCalledTimes(1)
  })

  it("送っている間に画面を閉じても、受け付けられたことは端末に残る", async () => {
    let accept = () => {}
    requestRekey.mockReturnValue(new Promise<void>((resolve) => (accept = resolve)) as never)
    const { unmount } = renderWithQuery(ui())
    await click("rekey-request")
    unmount()
    await act(async () => accept())
    expect(settle).toHaveBeenCalledWith(GROUP, true)
  })

  it("通信できなければ理由を出し、申し込んだとは出さず、鍵の確かめの同期も始めない", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    requestRekey.mockRejectedValue(new TypeError("Failed to fetch"))
    renderWithQuery(ui())
    await click("rekey-request")
    expect(await screen.findByTestId("rekey-error")).toBeInTheDocument()
    expect(screen.queryByTestId("rekey-requested")).toBeNull()
    await act(() => vi.advanceTimersByTimeAsync(31_000))
    expect(state.sync).not.toHaveBeenCalled()
    // 届いたか分からないので、端末の記録は消さない
    expect(settle).not.toHaveBeenCalled()
  })
})
