import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { FailedOperationView } from "@/infrastructure/sync/failedOperations"

const state = vi.hoisted(() => ({
  pendingCount: 0,
  failedCount: 0,
  isSyncing: false,
  isLocalMode: true,
  failed: [] as FailedOperationView[],
  discardFailed: vi.fn(),
}))

function syncValue() {
  return {
    pendingCount: state.pendingCount,
    failedCount: state.failedCount,
    isSyncing: state.isSyncing,
    lastSyncAt: null,
    sync: vi.fn(),
    discardFailed: state.discardFailed,
    engine,
  }
}

// 本物と同じく、描画ごとに変わらないエンジン
const engine = {
  listFailed: async () => state.failed,
  getState: () => ({ failedCount: state.failedCount }),
}

vi.mock("@/contexts/SyncContext", () => ({ useSync: () => syncValue() }))
vi.mock("@/hooks/useConnectivity", () => ({
  useConnectivity: () => ({ isOffline: false, isLocalMode: state.isLocalMode }),
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: "u1" }, status: "authenticated" }) }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), back: vi.fn() }) }))

import { SYNCED_DISPLAY_MS, SyncStatusBadge } from "../SyncStatusBadge"
import { SyncHeaderActions } from "../SyncHeaderActions"
import { Header } from "@/components/layouts/Header"

beforeEach(() => {
  state.pendingCount = 0
  state.failedCount = 0
  state.isSyncing = false
  state.isLocalMode = true
  state.failed = []
  state.discardFailed = vi.fn(async () => {
    state.failed = []
    state.failedCount = 0
  })
})

afterEach(() => {
  vi.useRealTimers()
})

describe("SyncStatusBadge", () => {
  it("未送信があると未同期の件数を出す（ホームのヘッダーの右）", () => {
    state.pendingCount = 3
    render(<Header title="買いたいもの" rightAction={<SyncHeaderActions />} />)
    expect(screen.getByRole("banner")).toHaveTextContent("未同期 3")
  })

  it("送信できない変更があると赤いバッジを押せるボタンで出す（未同期より先）", () => {
    state.failedCount = 1
    state.pendingCount = 2
    render(<SyncStatusBadge />)
    const button = screen.getByRole("button", { name: "送信できない変更 1" })
    expect(button.querySelector(".bg-red-600")).not.toBeNull()
    expect(screen.queryByText(/未同期/)).toBeNull()
  })

  it("送り終えると同期済みを出して 3 秒後に消す", () => {
    vi.useFakeTimers()
    state.pendingCount = 2
    const view = render(<SyncStatusBadge />)
    expect(screen.getByText("未同期 2")).toBeInTheDocument()
    state.pendingCount = 0
    view.rerender(<SyncStatusBadge />)
    expect(screen.getByText("同期済み")).toBeInTheDocument()
    act(() => vi.advanceTimersByTime(SYNCED_DISPLAY_MS - 1))
    expect(screen.getByText("同期済み")).toBeInTheDocument()
    act(() => vi.advanceTimersByTime(1))
    expect(screen.queryByText("同期済み")).toBeNull()
  })

  it("送り終えても送信できない変更が残れば同期済みを出さない", () => {
    state.pendingCount = 2
    const view = render(<SyncStatusBadge />)
    state.pendingCount = 0
    state.failedCount = 1
    view.rerender(<SyncStatusBadge />)
    expect(screen.queryByText("同期済み")).toBeNull()
    expect(screen.getByRole("button", { name: "送信できない変更 1" })).toBeInTheDocument()
  })

  it("変更がなければ何も出さない", () => {
    const { container } = render(<SyncStatusBadge />)
    expect(container).toBeEmptyDOMElement()
  })

  it("サーバーファーストでは同期の状態と更新のボタンを出さない", () => {
    state.isLocalMode = false
    state.pendingCount = 3
    state.failedCount = 1
    render(<SyncHeaderActions />)
    expect(screen.getByTestId("sync-header-actions")).toBeEmptyDOMElement()
  })
})

describe("FailedOperationsSheet（赤いバッジから開く）", () => {
  it("赤いバッジを押すと送信できなかった変更の一覧が開く", async () => {
    state.failedCount = 1
    state.failed = [{ opId: "op-1", label: "牛乳 を追加", reason: "権限がありません" }]
    render(<SyncStatusBadge />)
    fireEvent.click(screen.getByRole("button", { name: "送信できない変更 1" }))
    expect(await screen.findByText("牛乳 を追加")).toBeInTheDocument()
    expect(screen.getByTestId("bottom-sheet-title")).toHaveTextContent("送信できなかった変更 1 件")
    expect(screen.getByText("権限がありません")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "破棄" })).toBeInTheDocument()
  })

  it("ヘッダーから開いた一覧は、下のナビや知らせに隠れないよう、ヘッダーの外に描く", async () => {
    state.failedCount = 1
    state.failed = [{ opId: "op-1", label: "牛乳 を追加", reason: "権限がありません" }]
    render(<Header title="買いたいもの" rightAction={<SyncHeaderActions />} />)
    fireEvent.click(screen.getByRole("button", { name: "送信できない変更 1" }))
    await screen.findByText("牛乳 を追加")
    expect(screen.getByRole("banner")).not.toContainElement(screen.getByTestId("bottom-sheet"))
  })

  it("名前は HTML として入れない", async () => {
    state.failedCount = 1
    state.failed = [{ opId: "op-1", label: "<img src=x onerror=alert(1)> を追加", reason: "権限がありません" }]
    render(<SyncStatusBadge />)
    fireEvent.click(screen.getByRole("button", { name: "送信できない変更 1" }))
    expect(await screen.findByText("<img src=x onerror=alert(1)> を追加")).toBeInTheDocument()
    expect(screen.getByTestId("bottom-sheet").querySelector("img")).toBeNull()
  })

  it("すべて破棄するとシートを閉じ赤いバッジが消える", async () => {
    state.failedCount = 1
    state.failed = [{ opId: "op-1", label: "牛乳 を追加", reason: "権限がありません" }]
    const view = render(<SyncStatusBadge />)
    fireEvent.click(screen.getByRole("button", { name: "送信できない変更 1" }))
    fireEvent.click(await screen.findByRole("button", { name: "破棄" }))
    await waitFor(() => expect(state.discardFailed).toHaveBeenCalledWith("op-1"))
    view.rerender(<SyncStatusBadge />)
    await waitFor(() => expect(screen.queryByTestId("bottom-sheet")).toBeNull())
    expect(screen.queryByRole("button", { name: /送信できない変更/ })).toBeNull()
  })

  it("別のタブで破棄されていた変更は、破棄を押すと、件数が変わらなくても一覧から消える（#311）", async () => {
    // もうないので、何も破棄されず、件数も変わらない
    state.discardFailed = vi.fn(async () => {})
    state.failedCount = 1
    state.failed = [{ opId: "op-1", label: "牛乳 を追加", reason: "権限がありません" }]
    render(<SyncStatusBadge />)
    fireEvent.click(screen.getByRole("button", { name: "送信できない変更 1" }))
    await screen.findByText("牛乳 を追加")
    // 別のタブで op-1 を破棄したあと、別の変更が断られた（件数は 1 のまま）
    state.failed = [{ opId: "op-2", label: "卵 を変更", reason: "権限がありません" }]
    fireEvent.click(screen.getByRole("button", { name: "破棄" }))
    expect(await screen.findByText("卵 を変更")).toBeInTheDocument()
    expect(screen.queryByText("牛乳 を追加")).toBeNull()
  })

  it("別のタブで一覧が変わったら、件数が変わらなくても、同期のあとに読み直す（#311）", async () => {
    state.failedCount = 1
    state.failed = [{ opId: "op-1", label: "牛乳 を追加", reason: "権限がありません" }]
    const view = render(<SyncStatusBadge />)
    fireEvent.click(screen.getByRole("button", { name: "送信できない変更 1" }))
    await screen.findByText("牛乳 を追加")
    state.isSyncing = true
    view.rerender(<SyncStatusBadge />)
    state.failed = [{ opId: "op-2", label: "卵 を変更", reason: "権限がありません" }]
    state.isSyncing = false
    view.rerender(<SyncStatusBadge />)
    expect(await screen.findByText("卵 を変更")).toBeInTheDocument()
  })

  it("まだ残っていればシートは開いたまま", async () => {
    state.failedCount = 2
    state.failed = [
      { opId: "op-1", label: "牛乳 を追加", reason: "権限がありません" },
      { opId: "op-2", label: "卵 を変更", reason: "ほかの端末で削除されています" },
    ]
    state.discardFailed = vi.fn(async () => {
      state.failed = state.failed.slice(1)
      state.failedCount = 1
    })
    const view = render(<SyncStatusBadge />)
    fireEvent.click(screen.getByRole("button", { name: "送信できない変更 2" }))
    fireEvent.click((await screen.findAllByRole("button", { name: "破棄" }))[0])
    await waitFor(() => expect(state.discardFailed).toHaveBeenCalledTimes(1))
    view.rerender(<SyncStatusBadge />)
    expect(await screen.findByText("卵 を変更")).toBeInTheDocument()
    expect(screen.getByTestId("bottom-sheet")).toBeInTheDocument()
  })
})
