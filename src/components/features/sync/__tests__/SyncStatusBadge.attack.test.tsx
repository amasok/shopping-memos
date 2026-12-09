import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { FailedOperationView } from "@/infrastructure/sync/failedOperations"

const state = vi.hoisted(() => ({
  pendingCount: 0,
  failedCount: 0,
  isLocalMode: true,
  failed: [] as FailedOperationView[],
  discardFailed: vi.fn(),
  showError: vi.fn(),
}))

const engine = {
  listFailed: async () => state.failed,
  getState: () => ({ failedCount: state.failedCount }),
}

vi.mock("@/contexts/SyncContext", () => ({
  useSync: () => ({
    pendingCount: state.pendingCount,
    failedCount: state.failedCount,
    isSyncing: false,
    lastSyncAt: null,
    sync: vi.fn(),
    discardFailed: state.discardFailed,
    engine,
  }),
}))
vi.mock("@/hooks/useConnectivity", () => ({
  useConnectivity: () => ({ isOffline: false, isLocalMode: state.isLocalMode }),
}))
vi.mock("@/contexts/ToastContext", () => ({ useToast: () => ({ showError: state.showError, showToast: vi.fn() }) }))

import { SYNCED_DISPLAY_MS, SyncStatusBadge } from "../SyncStatusBadge"

const advance = (ms: number) => act(() => void vi.advanceTimersByTime(ms))

beforeEach(() => {
  state.pendingCount = 0
  state.failedCount = 0
  state.isLocalMode = true
  state.failed = []
  state.discardFailed = vi.fn(async () => {})
  state.showError = vi.fn()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("「同期済み」の 3 秒のタイマー", () => {
  it("2 秒と 3 秒の境目: 2999ms では出ていて 3000ms で消える", () => {
    vi.useFakeTimers()
    state.pendingCount = 2
    const view = render(<SyncStatusBadge />)
    state.pendingCount = 0
    view.rerender(<SyncStatusBadge />)
    expect(screen.getByText("同期済み")).toBeInTheDocument()
    advance(SYNCED_DISPLAY_MS - 1)
    expect(screen.getByText("同期済み")).toBeInTheDocument()
    advance(1)
    expect(screen.queryByText("同期済み")).toBeNull()
  })

  it("消えたあとに同じ件数で再描画しても出直さない", () => {
    vi.useFakeTimers()
    state.pendingCount = 1
    const view = render(<SyncStatusBadge />)
    state.pendingCount = 0
    view.rerender(<SyncStatusBadge />)
    advance(SYNCED_DISPLAY_MS)
    view.rerender(<SyncStatusBadge />)
    view.rerender(<SyncStatusBadge />)
    expect(screen.queryByText("同期済み")).toBeNull()
  })

  it("同期済みの表示中に未送信が増えたら未同期になり、また 0 になれば 3 秒数え直す", () => {
    vi.useFakeTimers()
    state.pendingCount = 1
    const view = render(<SyncStatusBadge />)
    state.pendingCount = 0
    view.rerender(<SyncStatusBadge />)
    advance(2000)
    state.pendingCount = 1
    view.rerender(<SyncStatusBadge />)
    expect(screen.getByText("未同期 1")).toBeInTheDocument()
    expect(screen.queryByText("同期済み")).toBeNull()
    state.pendingCount = 0
    view.rerender(<SyncStatusBadge />)
    advance(2999)
    expect(screen.getByText("同期済み")).toBeInTheDocument()
    advance(1)
    expect(screen.queryByText("同期済み")).toBeNull()
  })

  it("古いタイマーが新しい「同期済み」を早く消さない（2 回目は最初の 3 秒より後でも 3 秒出る）", () => {
    vi.useFakeTimers()
    state.pendingCount = 1
    const view = render(<SyncStatusBadge />)
    state.pendingCount = 0
    view.rerender(<SyncStatusBadge />)
    advance(2500)
    state.pendingCount = 1
    view.rerender(<SyncStatusBadge />)
    state.pendingCount = 0
    view.rerender(<SyncStatusBadge />)
    advance(1000)
    expect(screen.getByText("同期済み")).toBeInTheDocument()
  })

  it("3 件 → 1 件のように 0 にならない減り方では出さない", () => {
    vi.useFakeTimers()
    state.pendingCount = 3
    const view = render(<SyncStatusBadge />)
    state.pendingCount = 1
    view.rerender(<SyncStatusBadge />)
    expect(screen.queryByText("同期済み")).toBeNull()
    expect(screen.getByText("未同期 1")).toBeInTheDocument()
  })

  it("最初の描画から 0 件なら、何も出さず、タイマーも残さない", () => {
    vi.useFakeTimers()
    const view = render(<SyncStatusBadge />)
    expect(view.container).toBeEmptyDOMElement()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("表示中にアンマウントしてもタイマーを残さない", () => {
    vi.useFakeTimers()
    state.pendingCount = 1
    const view = render(<SyncStatusBadge />)
    state.pendingCount = 0
    view.rerender(<SyncStatusBadge />)
    view.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("未送信が 0 になると同時に送信できない変更が出たら、同期済みではなく赤いバッジだけ", () => {
    vi.useFakeTimers()
    state.pendingCount = 2
    const view = render(<SyncStatusBadge />)
    state.pendingCount = 0
    state.failedCount = 1
    view.rerender(<SyncStatusBadge />)
    expect(screen.queryByText("同期済み")).toBeNull()
    expect(screen.getByRole("button", { name: "送信できない変更 1" })).toBeInTheDocument()
    // 赤いバッジが消えても、その後に「同期済み」が遅れて出ない
    state.failedCount = 0
    view.rerender(<SyncStatusBadge />)
    expect(screen.queryByText("同期済み")).toBeNull()
  })

  it("サーバーファーストに切り替わると「同期済み」の表示も消える", () => {
    vi.useFakeTimers()
    state.pendingCount = 1
    const view = render(<SyncStatusBadge />)
    state.pendingCount = 0
    view.rerender(<SyncStatusBadge />)
    state.isLocalMode = false
    view.rerender(<SyncStatusBadge />)
    expect(view.container).toBeEmptyDOMElement()
  })
})

describe("赤いバッジとシート", () => {
  const one: FailedOperationView = { opId: "op-1", label: "牛乳 を追加", reason: "権限がありません" }

  it("名前に script・属性の破り・リンクが入っていても、要素を作らず文字のまま出す", async () => {
    state.failedCount = 1
    state.failed = [
      { opId: "a", label: `<script>window.__x=1</script> を追加`, reason: "権限がありません" },
      { opId: "b", label: `"><a href="javascript:alert(1)">x</a> を変更`, reason: "権限がありません" },
    ]
    state.failedCount = 2
    render(<SyncStatusBadge />)
    fireEvent.click(screen.getByRole("button", { name: "送信できない変更 2" }))
    expect(await screen.findByText(`<script>window.__x=1</script> を追加`)).toBeInTheDocument()
    const sheet = screen.getByTestId("bottom-sheet")
    expect(sheet.querySelector("script")).toBeNull()
    expect(sheet.querySelector("a")).toBeNull()
    expect((window as unknown as { __x?: number }).__x).toBeUndefined()
  })

  it("破棄が失敗したら失敗を知らせ、シートは閉じず、もう一度押せる", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    state.failedCount = 1
    state.failed = [one]
    state.discardFailed = vi.fn(async () => {
      throw new Error("db closed")
    })
    render(<SyncStatusBadge />)
    fireEvent.click(screen.getByRole("button", { name: "送信できない変更 1" }))
    fireEvent.click(await screen.findByRole("button", { name: "破棄" }))
    await waitFor(() => expect(state.showError).toHaveBeenCalledWith("破棄できませんでした"))
    expect(screen.getByTestId("bottom-sheet")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "破棄" })).toBeEnabled()
  })

  it("破棄の途中は、ほかの行の破棄も押せない（二度押しで 2 回呼ばない）", async () => {
    state.failedCount = 2
    state.failed = [one, { opId: "op-2", label: "卵 を変更", reason: "ほかの端末で削除されています" }]
    let release!: () => void
    state.discardFailed = vi.fn(() => new Promise<void>((resolve) => (release = resolve)))
    render(<SyncStatusBadge />)
    fireEvent.click(screen.getByRole("button", { name: "送信できない変更 2" }))
    const buttons = await screen.findAllByRole("button", { name: "破棄" })
    fireEvent.click(buttons[0])
    fireEvent.click(buttons[0])
    fireEvent.click(buttons[1])
    expect(state.discardFailed).toHaveBeenCalledTimes(1)
    await act(async () => release())
  })

  it("シートを開いたまま failed が外から 0 になっても、あとで新しい failed が出たときに勝手に開き直さない", async () => {
    state.failedCount = 1
    state.failed = [one]
    const view = render(<SyncStatusBadge />)
    fireEvent.click(screen.getByRole("button", { name: "送信できない変更 1" }))
    await screen.findByText("牛乳 を追加")
    // ほかの経路で failed が消える（別のタブの破棄など）
    state.failedCount = 0
    state.failed = []
    view.rerender(<SyncStatusBadge />)
    // 新しい failed が出る
    state.failedCount = 1
    state.failed = [one]
    view.rerender(<SyncStatusBadge />)
    expect(screen.queryByTestId("bottom-sheet-title")).toBeNull()
  })

  it("未送信と送信できない変更が両方あるときは、赤いバッジだけで「未同期」は出さない", () => {
    state.failedCount = 1
    state.pendingCount = 5
    render(<SyncStatusBadge />)
    expect(screen.queryByText(/未同期/)).toBeNull()
    expect(screen.getByRole("button", { name: "送信できない変更 1" })).toBeInTheDocument()
  })
})
