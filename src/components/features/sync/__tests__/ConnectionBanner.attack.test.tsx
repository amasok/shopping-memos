import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { act, render, renderHook, screen } from "@testing-library/react"

/**
 * ConnectionBanner・useOnlineOnly・SessionRecovery を、条件の組み合わせで壊しにいく（#62 O9 段階 1）
 */
const state = vi.hoisted(() => ({
  syncOnline: true,
  lastSyncAt: null as Date | null,
  status: "authenticated" as string,
  user: { id: "u1" } as { id: string } | null,
  isMergeCompleted: true,
  refresh: vi.fn(async () => {}),
}))

vi.mock("@/contexts/SyncContext", () => ({ useSync: () => ({ isOnline: state.syncOnline, lastSyncAt: state.lastSyncAt }) }))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: state.user, status: state.status, refresh: state.refresh }),
}))
vi.mock("@/contexts/DataMergeContext", () => ({ useDataMerge: () => ({ isMergeCompleted: state.isMergeCompleted }) }))

import { ConnectionBanner } from "../ConnectionBanner"
import { SessionRecovery } from "../SessionRecovery"
import { useOnlineOnly, ONLINE_ONLY_HINT } from "@/hooks/useOnlineOnly"

function setNavigatorOnline(value: boolean) {
  Object.defineProperty(navigator, "onLine", { configurable: true, get: () => value })
}

beforeEach(() => {
  state.syncOnline = true
  state.lastSyncAt = null
  state.status = "authenticated"
  state.user = { id: "u1" }
  state.isMergeCompleted = true
  state.refresh.mockReset().mockResolvedValue(undefined)
  setNavigatorOnline(true)
})

afterEach(() => {
  vi.unstubAllEnvs()
  setNavigatorOnline(true)
})

const FLAGS = ["true", "false", "TRUE", "1", "", undefined] as const
const STATUSES = ["authenticated", "offline", "loading", "unauthenticated"] as const
const bools = [true, false] as const

describe("ConnectionBanner と useOnlineOnly の条件の全組み合わせ", () => {
  for (const flag of FLAGS) {
    for (const status of STATUSES) {
      for (const hasUser of bools) {
        for (const merged of bools) {
          for (const browserOnline of bools) {
            for (const syncOnline of bools) {
              const local = flag === "true" && hasUser && merged
              const offline = !browserOnline || !syncOnline || status === "offline"
              const bannerShown = local && (status === "authenticated" || status === "offline") && offline
              const name = `フラグ ${String(flag)}・${status}・user ${hasUser}・merge 済み ${merged}・ブラウザ online ${browserOnline}・同期 online ${syncOnline} → バナー ${bannerShown}・押せない ${local && offline}`
              it(name, () => {
                vi.stubEnv("NEXT_PUBLIC_LOCAL_FIRST", flag as string)
                state.status = status
                state.user = hasUser ? { id: "u1" } : null
                state.isMergeCompleted = merged
                state.syncOnline = syncOnline
                setNavigatorOnline(browserOnline)
                const { container } = render(<ConnectionBanner />)
                expect(container.querySelectorAll('[data-testid="connection-banner"]').length).toBe(bannerShown ? 1 : 0)
                const { result } = renderHook(() => useOnlineOnly())
                expect(result.current.disabled).toBe(local && offline)
                expect(result.current.hint).toBe(local && offline ? ONLINE_ONLY_HINT : null)
              })
            }
          }
        }
      }
    }
  }
})

describe("ConnectionBanner の更新", () => {
  it("offline → authenticated に戻ると（ブラウザは online のまま）バナーが消える", () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_FIRST", "true")
    state.status = "offline"
    const { rerender } = render(<ConnectionBanner />)
    expect(screen.getByRole("status")).toBeInTheDocument()
    state.status = "authenticated"
    rerender(<ConnectionBanner />)
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("同期が通信のエラーから戻る（syncOnline が true に戻る）と消える", () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_FIRST", "true")
    state.syncOnline = false
    const { rerender } = render(<ConnectionBanner />)
    expect(screen.getByRole("status")).toBeInTheDocument()
    state.syncOnline = true
    rerender(<ConnectionBanner />)
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("offline / online のイベントが連続しても、バナーは常に 0 か 1 個", () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_FIRST", "true")
    const { container } = render(<ConnectionBanner />)
    for (let i = 0; i < 6; i++) {
      act(() => {
        setNavigatorOnline(i % 2 === 1)
        window.dispatchEvent(new Event(i % 2 === 1 ? "online" : "offline"))
      })
      expect(container.querySelectorAll('[data-testid="connection-banner"]').length).toBe(i % 2 === 1 ? 0 : 1)
    }
  })
})

describe("SessionRecovery の取り直し", () => {
  it("offline → authenticated → offline で同じ lastSyncAt のままなら、取り直さない", () => {
    state.status = "offline"
    state.lastSyncAt = new Date(1000)
    const { rerender } = render(<SessionRecovery />)
    state.refresh.mockClear()
    state.status = "authenticated"
    rerender(<SessionRecovery />)
    state.status = "offline"
    rerender(<SessionRecovery />)
    expect(state.refresh).not.toHaveBeenCalled()
  })

  it("lastSyncAt が null に戻っても取り直さない（成功の印ではない）", () => {
    state.lastSyncAt = new Date(1000)
    const { rerender } = render(<SessionRecovery />)
    state.refresh.mockClear()
    state.lastSyncAt = null
    rerender(<SessionRecovery />)
    expect(state.refresh).not.toHaveBeenCalled()
  })

  it("同じ時刻の別の Date オブジェクトでは取り直さない", () => {
    state.lastSyncAt = new Date(1000)
    const { rerender } = render(<SessionRecovery />)
    state.refresh.mockClear()
    state.lastSyncAt = new Date(1000)
    rerender(<SessionRecovery />)
    expect(state.refresh).not.toHaveBeenCalled()
  })

  it("何も描画しない", () => {
    const { container } = render(<SessionRecovery />)
    expect(container).toBeEmptyDOMElement()
  })
})
