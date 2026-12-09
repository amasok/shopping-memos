import { describe, it, expect, vi, beforeEach } from "vitest"
import { render } from "@testing-library/react"

const state = vi.hoisted(() => ({
  status: "offline" as string,
  lastSyncAt: null as Date | null,
  refresh: vi.fn(async () => {}),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ status: state.status, refresh: state.refresh }),
}))
vi.mock("@/contexts/SyncContext", () => ({
  useSync: () => ({ lastSyncAt: state.lastSyncAt }),
}))

import { SessionRecovery } from "../SessionRecovery"

beforeEach(() => {
  state.status = "offline"
  state.lastSyncAt = null
  state.refresh.mockClear()
})

describe("SessionRecovery（#62 O9 の D1）", () => {
  it("5xx で offline になったあと同期が成功するとセッションを取り直す", () => {
    const { rerender } = render(<SessionRecovery />)
    expect(state.refresh).not.toHaveBeenCalled()
    state.lastSyncAt = new Date(1000)
    rerender(<SessionRecovery />)
    expect(state.refresh).toHaveBeenCalledTimes(1)
    // 同じ時刻のまま描画し直しても、取り直さない
    rerender(<SessionRecovery />)
    expect(state.refresh).toHaveBeenCalledTimes(1)
    state.lastSyncAt = new Date(2000)
    rerender(<SessionRecovery />)
    expect(state.refresh).toHaveBeenCalledTimes(2)
  })

  it.each(["authenticated", "unauthenticated", "loading"])("%s のときは同期が成功しても取り直さない", (status) => {
    state.status = status
    const { rerender } = render(<SessionRecovery />)
    state.lastSyncAt = new Date(1000)
    rerender(<SessionRecovery />)
    expect(state.refresh).not.toHaveBeenCalled()
  })
})
