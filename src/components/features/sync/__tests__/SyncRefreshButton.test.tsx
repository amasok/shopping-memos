import { beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"

const state = vi.hoisted(() => ({
  isSyncing: false,
  isOffline: false,
  isLocalMode: true,
  hasEngine: true,
  lastSyncAt: null as Date | null,
  conflicts: 0,
  sync: vi.fn(),
}))

vi.mock("@/contexts/SyncContext", () => ({
  CONFLICT_TOAST_TEXT: "他の端末の変更を反映しました",
  useSync: () => ({
    isSyncing: state.isSyncing,
    sync: state.sync,
    engine: state.hasEngine
      ? { getState: () => ({ lastSyncAt: state.lastSyncAt }), getLastConflictCount: () => state.conflicts }
      : null,
  }),
}))
vi.mock("@/hooks/useConnectivity", () => ({
  useConnectivity: () => ({ isOffline: state.isOffline, isLocalMode: state.isLocalMode }),
}))

import { ToastProvider } from "@/contexts/ToastContext"
import { REFRESHED_TOAST_TEXT, SyncRefreshButton } from "../SyncRefreshButton"

const renderButton = () => render(<ToastProvider><SyncRefreshButton /></ToastProvider>)
const button = () => screen.getByRole("button", { name: "最新の状態にする" })

beforeEach(() => {
  state.isSyncing = false
  state.isOffline = false
  state.isLocalMode = true
  state.hasEngine = true
  state.conflicts = 0
  state.lastSyncAt = new Date("2026-12-01T00:00:00Z")
  state.sync = vi.fn(async () => {
    state.lastSyncAt = new Date("2026-12-01T00:01:00Z")
  })
})

describe("SyncRefreshButton", () => {
  it("更新を押すと同期して「最新の状態です」と知らせる", async () => {
    renderButton()
    fireEvent.click(button())
    await waitFor(() => expect(screen.getByText(REFRESHED_TOAST_TEXT)).toBeInTheDocument())
    expect(state.sync).toHaveBeenCalledTimes(1)
  })

  it("初めての同期（前の時刻なし）でも成功を知らせる", async () => {
    state.lastSyncAt = null
    renderButton()
    fireEvent.click(button())
    expect(await screen.findByText(REFRESHED_TOAST_TEXT)).toBeInTheDocument()
  })

  it("時計の補正で時刻が戻っても、変わっていれば成功とみなす", async () => {
    state.sync = vi.fn(async () => {
      state.lastSyncAt = new Date("2026-11-30T23:59:00Z")
    })
    renderButton()
    fireEvent.click(button())
    expect(await screen.findByText(REFRESHED_TOAST_TEXT)).toBeInTheDocument()
  })

  it("同期の間は更新を押せず、回る表示にする", () => {
    state.isSyncing = true
    renderButton()
    expect(button()).toBeDisabled()
    expect(button().querySelector("svg")).toHaveClass("animate-spin")
  })

  it("オフラインでは更新を押せない", () => {
    state.isOffline = true
    renderButton()
    expect(button()).toBeDisabled()
  })

  it("更新に失敗したら（最終同期の時刻が変わらない）失敗を知らせ、「最新の状態です」は出さない", async () => {
    state.sync = vi.fn(async () => {})
    renderButton()
    fireEvent.click(button())
    expect(await screen.findByText(/最新の状態にできませんでした/)).toBeInTheDocument()
    expect(screen.queryByText(REFRESHED_TOAST_TEXT)).toBeNull()
  })

  it("同期が例外を投げても失敗を知らせる", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    state.sync = vi.fn(async () => {
      throw new Error("boom")
    })
    renderButton()
    fireEvent.click(button())
    expect(await screen.findByText(/最新の状態にできませんでした/)).toBeInTheDocument()
  })

  it("競合をサーバーの値にした更新では、競合の知らせも「最新の状態です」と一緒に出す（#311）", async () => {
    state.sync = vi.fn(async () => {
      state.conflicts = 1
      state.lastSyncAt = new Date("2026-12-01T00:01:00Z")
    })
    renderButton()
    fireEvent.click(button())
    expect(await screen.findByText("他の端末の変更を反映しました。最新の状態です")).toBeInTheDocument()
  })

  it("競合をサーバーの値にしたあとで更新に失敗したら、競合の知らせも失敗と一緒に出す（#311）", async () => {
    state.sync = vi.fn(async () => {
      state.conflicts = 1
    })
    renderButton()
    fireEvent.click(button())
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "他の端末の変更を反映しました。最新の状態にできませんでした。もう一度お試しください"
    )
  })

  it("サーバーファーストでは出さない", () => {
    state.isLocalMode = false
    renderButton()
    expect(screen.queryByRole("button", { name: "最新の状態にする" })).toBeNull()
  })
})
