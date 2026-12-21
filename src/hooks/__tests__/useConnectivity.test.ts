import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { act, renderHook } from "@testing-library/react"

const state = vi.hoisted(() => ({
  syncOnline: true,
  status: "authenticated" as string,
  user: { id: "u1" } as { id: string } | null,
  isMergeCompleted: true,
}))

vi.mock("@/contexts/SyncContext", () => ({ useSync: () => ({ isOnline: state.syncOnline }) }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: state.user, status: state.status }) }))
vi.mock("@/contexts/DataMergeContext", () => ({ useDataMerge: () => ({ isMergeCompleted: state.isMergeCompleted }) }))

import { useConnectivity } from "../useConnectivity"
import { ONLINE_ONLY_HINT, useOnlineOnly } from "../useOnlineOnly"

function setNavigatorOnline(value: boolean) {
  Object.defineProperty(navigator, "onLine", { configurable: true, get: () => value })
}

beforeEach(() => {
  state.syncOnline = true
  state.status = "authenticated"
  state.user = { id: "u1" }
  state.isMergeCompleted = true
  setNavigatorOnline(true)
})

afterEach(() => {
  vi.unstubAllEnvs()
  setNavigatorOnline(true)
})

describe("useConnectivity（#62 O9 の D5）", () => {
  it("すべてオンラインならオフラインではない", () => {
    const { result } = renderHook(() => useConnectivity())
    expect(result.current).toEqual({ isOffline: false, isLocalMode: true })
  })

  it("navigator.onLine が false ならオフライン（offline イベントで変わる）", () => {
    const { result } = renderHook(() => useConnectivity())
    act(() => {
      setNavigatorOnline(false)
      window.dispatchEvent(new Event("offline"))
    })
    expect(result.current.isOffline).toBe(true)
    act(() => {
      setNavigatorOnline(true)
      window.dispatchEvent(new Event("online"))
    })
    expect(result.current.isOffline).toBe(false)
  })

  it("navigator.onLine が true でも同期が通信のエラーならオフラインで、次の同期が成功したらオンラインに戻る", () => {
    state.syncOnline = false
    const { result, rerender } = renderHook(() => useConnectivity())
    expect(result.current.isOffline).toBe(true)
    state.syncOnline = true
    rerender()
    expect(result.current.isOffline).toBe(false)
  })

  it("セッションが offline ならオフライン", () => {
    state.status = "offline"
    const { result } = renderHook(() => useConnectivity())
    expect(result.current.isOffline).toBe(true)
  })

  it.each([
    ["ゲスト", { user: null, isMergeCompleted: false }],
    ["merge の前", { user: { id: "u1" }, isMergeCompleted: false }],
  ])("%s ではローカルファーストのモードではない", (_label, c) => {
    state.user = c.user
    state.isMergeCompleted = c.isMergeCompleted
    const { result } = renderHook(() => useConnectivity())
    expect(result.current.isLocalMode).toBe(false)
  })

  it("ログイン中で merge 済みなら、消したフラグ（NEXT_PUBLIC_LOCAL_FIRST）が false で残っていてもローカルファースト（#62 O11）", () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_FIRST", "false")
    state.syncOnline = false
    const { result } = renderHook(() => useConnectivity())
    expect(result.current.isLocalMode).toBe(true)
    expect(result.current.isOffline).toBe(true)
  })
})

describe("useOnlineOnly（#62 O9 の D6）", () => {
  it("ローカルファーストでオフラインなら押せず、ヒントを出す", () => {
    state.syncOnline = false
    const { result } = renderHook(() => useOnlineOnly())
    expect(result.current).toEqual({ disabled: true, hint: ONLINE_ONLY_HINT })
  })

  it("オンラインなら押せる", () => {
    const { result } = renderHook(() => useOnlineOnly())
    expect(result.current).toEqual({ disabled: false, hint: null })
  })

  it("消したフラグが false で残っていても、オフラインなら押せない（#62 O11）", () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_FIRST", "false")
    state.syncOnline = false
    const { result } = renderHook(() => useOnlineOnly())
    expect(result.current.disabled).toBe(true)
  })
})
