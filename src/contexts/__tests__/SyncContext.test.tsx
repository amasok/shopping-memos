import { act, render, renderHook, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

interface FakeEngine {
  options: Record<string, unknown>
  snapshot: { lastSyncAt: Date | null }
  start: ReturnType<typeof vi.fn>
  sync: ReturnType<typeof vi.fn>
  stop: ReturnType<typeof vi.fn>
  requestSync: ReturnType<typeof vi.fn>
  setOnline: ReturnType<typeof vi.fn>
  discardFailed: ReturnType<typeof vi.fn>
}

const state = vi.hoisted(() => ({
  user: { id: "user-1" } as { id: string } | null,
  isMergeCompleted: true,
  engines: [] as FakeEngine[],
  push: vi.fn(),
  pull: vi.fn(),
  key: null as { version: number; key: CryptoKey } | null,
  copy: null as { generation: number; encryptionStarted: boolean; wraps: never[] } | null,
}))

vi.mock("@/components/features/e2ee/useE2eeApi", () => {
  const api = { getKeySet: async () => null }
  return { useE2eeApi: () => api }
})
vi.mock("@/modules/e2ee/infrastructure/deviceKeys", () => ({
  deviceKeys: { currentKey: () => state.key, readKeySet: async () => state.copy },
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: state.user }) }))
vi.mock("@/contexts/DataMergeContext", () => ({ useDataMerge: () => ({ isMergeCompleted: state.isMergeCompleted }) }))
vi.mock("@/lib/db/userDb", () => ({ getUserDb: (id: string) => ({ name: `db-${id}` }) }))
const client = { sync: { push: { mutate: state.push }, pull: { query: state.pull } } }
const invalidateGroups = vi.hoisted(() => vi.fn())
vi.mock("@/infrastructure/trpc/client", () => ({
  trpc: { useUtils: () => ({ client, identity: { getGroups: { invalidate: invalidateGroups } } }) },
}))
vi.mock("@/modules/e2ee/infrastructure/groupKeyStore", async (importOriginal) => {
  const { createMemoryStore } = await import("@/modules/e2ee/application/client/__tests__/fakeGroupServer")
  return { ...(await importOriginal<object>()), userGroupKeyStore: () => createMemoryStore().store }
})
vi.mock("@/infrastructure/sync/SyncEngine", () => ({
  SyncEngine: class {
    listeners = new Set<() => void>()
    snapshot = {
      isOnline: true, isSyncing: false, pendingCount: 3, failedCount: 1, lastSyncAt: null as Date | null, sessionExpired: false, clientTooOld: false, stuck: false,
    }
    start = vi.fn(async () => {})
    sync = vi.fn(async () => {})
    stop = vi.fn()
    requestSync = vi.fn()
    setOnline = vi.fn()
    discardFailed = vi.fn(async () => {})
    constructor(public options: Record<string, unknown>) {
      state.engines.push(this as never)
    }
    getState = () => this.snapshot
    subscribe = (listener: () => void) => {
      this.listeners.add(listener)
      return () => this.listeners.delete(listener)
    }
  },
}))

import { isDbBlocked } from "@/lib/db/versionEvents"
import type { GroupKeyring } from "@/modules/e2ee/application/client/groupKeyring"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { ToastProvider } from "../ToastContext"
import { CONFLICT_TOAST_TEXT, RESUME_SYNC_INTERVAL_MS, SyncProvider, useSync } from "../SyncContext"

function Probe() {
  const sync = useSync()
  return (
    <div>
      <span data-testid="counts">{`${sync.pendingCount}/${sync.failedCount}/${sync.engine ? "on" : "off"}`}</span>
      <button onClick={() => void sync.sync()}>sync</button>
      <button onClick={() => sync.requestSync()}>request</button>
      <button onClick={() => void sync.discardFailed("op-1")}>discard</button>
    </div>
  )
}

const renderProvider = () => render(<SyncProvider><Probe /></SyncProvider>)
const latest = () => state.engines.at(-1)!

beforeEach(() => {
  state.user = { id: "user-1" }
  state.isMergeCompleted = true
  state.engines = []
  state.key = null
  state.copy = null
})

afterEach(() => {
  vi.useRealTimers()
})

describe("SyncProvider", () => {
  it("ゲストでは同期エンジンを作らない", () => {
    state.user = null
    renderProvider()
    expect(state.engines).toHaveLength(0)
    expect(screen.getByTestId("counts")).toHaveTextContent("0/0/off")
  })

  it("merge が終わるまでは同期しない", () => {
    state.isMergeCompleted = false
    renderProvider()
    expect(state.engines).toHaveLength(0)
  })

  it("ログイン中はユーザーの DB でエンジンを作り、起動時に同期する", async () => {
    renderProvider()
    await vi.waitFor(() => expect(latest().sync).toHaveBeenCalledTimes(1))
    expect(latest().options).toMatchObject({ db: { name: "db-user-1" }, lockName: "shopping-memos-sync-user-1" })
    expect(screen.getByTestId("counts")).toHaveTextContent("3/1/on")
  })

  it("エンジンにモードを渡さない（drain のモードは #62 O11 で消した。いつも push と pull をする）", () => {
    renderProvider()
    expect(latest().options).not.toHaveProperty("mode")
  })

  it("transport は、この画面の利用者の ID を付けて sync.push / sync.pull を呼ぶ", async () => {
    renderProvider()
    const transport = latest().options.transport as { push: (i: unknown) => unknown; pull: (i: unknown) => unknown }
    await transport.push({ protocolVersion: 1, operations: [] })
    await transport.pull({ protocolVersion: 1 })
    expect(state.push).toHaveBeenCalledWith({ protocolVersion: 1, operations: [], expectedUserId: "user-1" })
    expect(state.pull).toHaveBeenCalledWith({ protocolVersion: 1, expectedUserId: "user-1" })
  })

  it("online で同期し、offline で状態を変える", async () => {
    renderProvider()
    await vi.waitFor(() => expect(latest().sync).toHaveBeenCalledTimes(1))
    act(() => {
      window.dispatchEvent(new Event("offline"))
      window.dispatchEvent(new Event("online"))
    })
    expect(latest().setOnline.mock.calls).toEqual([[false], [true]])
    expect(latest().sync).toHaveBeenCalledTimes(2)
  })

  it("前面に戻ったら、前回の同期から 30 秒以上空いたときだけ同期する", async () => {
    renderProvider()
    await vi.waitFor(() => expect(latest().sync).toHaveBeenCalledTimes(1))
    const engine = latest()
    engine.snapshot.lastSyncAt = new Date(Date.now() - 1000)
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
    expect(engine.sync).toHaveBeenCalledTimes(1)
    engine.snapshot.lastSyncAt = new Date(Date.now() - RESUME_SYNC_INTERVAL_MS)
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
    expect(engine.sync).toHaveBeenCalledTimes(2)
  })

  it("手動の同期と書き込み後の同期をエンジンに渡す", async () => {
    renderProvider()
    await vi.waitFor(() => expect(latest().sync).toHaveBeenCalledTimes(1))
    act(() => screen.getByText("sync").click())
    act(() => screen.getByText("request").click())
    expect(latest().sync).toHaveBeenCalledTimes(2)
    expect(latest().requestSync).toHaveBeenCalledTimes(1)
  })

  it("ログアウトしたらエンジンを止める", () => {
    const view = renderProvider()
    const engine = latest()
    state.user = null
    view.rerender(<SyncProvider><Probe /></SyncProvider>)
    expect(engine.stop).toHaveBeenCalled()
    expect(screen.getByTestId("counts")).toHaveTextContent("0/0/off")
  })

  it("競合の件数が届くと「他の端末の変更を反映しました」を 1 回知らせる", () => {
    render(<ToastProvider><SyncProvider><Probe /></SyncProvider></ToastProvider>)
    const onConflictBatch = latest().options.onConflictBatch as (count: number) => void
    act(() => onConflictBatch(3))
    expect(screen.getAllByText(CONFLICT_TOAST_TEXT)).toHaveLength(1)
  })

  it("グループが切り替わったと知ったら、前に読んだ平文の名前を使わないよう、グループの一覧を取り直す（#300）", async () => {
    renderProvider()
    await vi.waitFor(() => expect(latest().sync).toHaveBeenCalledTimes(1))
    const keyring = latest().options.groupKeys as GroupKeyring
    const observe = (state: "plain" | "switching" | "encrypted") =>
      act(() =>
        keyring.observe(["g1"], [{ id: "g1", state, currentKeyId: "k", rotationNeeded: false, approvableRequests: 0 }])
      )
    await observe("plain")
    await observe("switching")
    expect(invalidateGroups).not.toHaveBeenCalled()
    await observe("encrypted")
    await observe("encrypted")
    expect(invalidateGroups).toHaveBeenCalledTimes(1)
  })

  it("鍵が開いたら同期する。同じ鍵のままの知らせでは同期しない（#299）", async () => {
    renderProvider()
    await vi.waitFor(() => expect(latest().sync).toHaveBeenCalledTimes(1))
    const notify = () => act(() => {
      keyVault.addPendingPrf({ credentialId: "c", output: new Uint8Array(32) })
      keyVault.takePendingPrfs()
    })
    notify()
    expect(latest().sync).toHaveBeenCalledTimes(1)
    state.key = { version: 1, key: {} as CryptoKey }
    notify()
    expect(latest().sync).toHaveBeenCalledTimes(2)
  })

  it("暗号化が始まった利用者は、オフラインで開いても、鍵が閉じている間は平文を積ませない（#299）", async () => {
    state.copy = { generation: 1, encryptionStarted: true, wraps: [] }
    const { result } = renderHook(() => useSync(), { wrapper: SyncProvider })
    await vi.waitFor(() => expect(latest().start).toHaveBeenCalled())
    expect(() => result.current.sealingKey!()).toThrow("暗号化の鍵を開いてから")
    state.key = { version: 1, key: {} as CryptoKey }
    expect(result.current.sealingKey!()).toBe(state.key)
  })

  describe("同期を始められないときの案内（#354）", () => {
    const setSnapshot = (patch: object) =>
      act(() => {
        const engine = latest() as unknown as { snapshot: object; listeners: Set<() => void> }
        engine.snapshot = { ...engine.snapshot, ...patch }
        engine.listeners.forEach((listener) => listener())
      })

    it("初回の同期の前にロックを取れないと案内が出る。始められたら消える", () => {
      renderProvider()
      expect(isDbBlocked()).toBe(false)
      setSnapshot({ stuck: true })
      expect(isDbBlocked()).toBe(true)
      setSnapshot({ stuck: false })
      expect(isDbBlocked()).toBe(false)
    })

    it("同期済みの端末ではロックを取れなくても案内を出さない", () => {
      renderProvider()
      setSnapshot({ stuck: true, lastSyncAt: new Date() })
      expect(isDbBlocked()).toBe(false)
    })

    it("ログアウトしたら案内を残さない", () => {
      const view = renderProvider()
      setSnapshot({ stuck: true })
      state.user = null
      view.rerender(<SyncProvider><Probe /></SyncProvider>)
      expect(isDbBlocked()).toBe(false)
    })
  })

  it("破棄をエンジンに渡す", async () => {
    renderProvider()
    act(() => screen.getByText("discard").click())
    await vi.waitFor(() => expect(latest().discardFailed).toHaveBeenCalledWith("op-1"))
  })

  it("SyncProvider の外では useSync がエラーになる", () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    expect(() => render(<Probe />)).toThrow("useSync must be used within a SyncProvider")
  })
})
