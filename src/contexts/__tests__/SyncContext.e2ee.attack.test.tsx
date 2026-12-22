import { act, render } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

/** 端末の鍵の写しを読んでいる間に、同期をやめる場合（#299） */
const state = vi.hoisted(() => ({
  engines: [] as Array<{ calls: string[] }>,
  finishRead: null as null | (() => void),
}))
vi.mock("@/components/features/e2ee/useE2eeApi", () => {
  const api = { getKeySet: async () => null }
  return { useE2eeApi: () => api }
})
vi.mock("@/modules/e2ee/infrastructure/deviceKeys", () => ({
  deviceKeys: {
    currentKey: () => null,
    readKeySet: () => new Promise((resolve) => (state.finishRead = () => resolve(null))),
  },
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: "user-1" } }) }))
vi.mock("@/contexts/DataMergeContext", () => ({ useDataMerge: () => ({ isMergeCompleted: true }) }))
vi.mock("@/lib/db/userDb", () => ({ getUserDb: () => ({}) }))
vi.mock("@/infrastructure/trpc/client", () => ({ trpc: { useUtils: () => utils } }))
const utils = vi.hoisted(() => ({ client: {} }))
vi.mock("@/infrastructure/sync/SyncEngine", () => ({
  SyncEngine: class {
    calls: string[] = []
    snapshot = { isOnline: true, isSyncing: false, pendingCount: 0, failedCount: 0, lastSyncAt: null, sessionExpired: false, clientTooOld: false, stuck: false }
    constructor() {
      state.engines.push(this)
    }
    start = async () => void this.calls.push("start")
    sync = async () => void this.calls.push("sync")
    stop = async () => void this.calls.push("stop")
    setOnline = () => {}
    getState = () => this.snapshot
    subscribe = () => () => {}
  },
}))

import { ToastProvider } from "../ToastContext"
import { SyncProvider } from "../SyncContext"

describe("SyncProvider の後始末", () => {
  it("止めたエンジンを、後から動かし直さない（start は止めた印を戻してしまう）", async () => {
    const view = render(
      <ToastProvider>
        <SyncProvider>
          <p />
        </SyncProvider>
      </ToastProvider>
    )
    view.unmount()
    await act(async () => state.finishRead!())
    expect(state.engines.at(-1)!.calls).toEqual(["stop"])
  })
})
