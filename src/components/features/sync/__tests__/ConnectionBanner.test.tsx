import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { act, render, screen } from "@testing-library/react"

const state = vi.hoisted(() => ({
  syncOnline: true,
  status: "authenticated" as string,
  user: { id: "u1" } as { id: string } | null,
  isMergeCompleted: true,
}))

vi.mock("@/contexts/SyncContext", () => ({ useSync: () => ({ isOnline: state.syncOnline }) }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: state.user, status: state.status }) }))
vi.mock("@/contexts/DataMergeContext", () => ({ useDataMerge: () => ({ isMergeCompleted: state.isMergeCompleted }) }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), back: vi.fn() }) }))

import { ConnectionBanner, OFFLINE_BANNER_TEXT } from "../ConnectionBanner"
import { Header } from "@/components/layouts/Header"

function setNavigatorOnline(value: boolean) {
  Object.defineProperty(navigator, "onLine", { configurable: true, get: () => value })
}

function goOffline() {
  act(() => {
    setNavigatorOnline(false)
    window.dispatchEvent(new Event("offline"))
  })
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

describe("ConnectionBanner（#62 O9 の D5）", () => {
  it("ローカルファーストでオフラインになるとバナーが出る（role=status）", () => {
    render(<ConnectionBanner />)
    expect(screen.queryByRole("status")).toBeNull()
    goOffline()
    expect(screen.getByRole("status")).toHaveTextContent(OFFLINE_BANNER_TEXT)
    expect(OFFLINE_BANNER_TEXT).toBe("オフライン — 変更はこの端末に保存されます")
  })

  it("オンラインに戻るとバナーが消える", () => {
    render(<ConnectionBanner />)
    goOffline()
    expect(screen.getByRole("status")).toBeInTheDocument()
    act(() => {
      setNavigatorOnline(true)
      window.dispatchEvent(new Event("online"))
    })
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("セッションが offline（lastKnownUser で表示中）でもバナーが出る", () => {
    state.status = "offline"
    render(<ConnectionBanner />)
    expect(screen.getByRole("status")).toHaveTextContent(OFFLINE_BANNER_TEXT)
  })

  it("同期が通信のエラーでもバナーが出る", () => {
    state.syncOnline = false
    render(<ConnectionBanner />)
    expect(screen.getByRole("status")).toBeInTheDocument()
  })

  it.each([
    ["ゲスト", () => {
      state.user = null
      state.status = "unauthenticated"
      state.isMergeCompleted = false
    }],
    ["merge の前", () => {
      state.isMergeCompleted = false
    }],
  ])("%s ではオフラインでもバナーを出さない", (_label, setup) => {
    setup()
    render(<ConnectionBanner />)
    goOffline()
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("消したフラグ（NEXT_PUBLIC_LOCAL_FIRST）が false で残っていても、ログイン中はオフラインでバナーを出す（#62 O11）", () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_FIRST", "false")
    render(<ConnectionBanner />)
    goOffline()
    expect(screen.getByTestId("connection-banner")).toBeInTheDocument()
  })

  it.each([false, true])("Header（戻るボタン %s）ではバーの下（header の中）にバナーが出る", (showBackButton) => {
    render(<Header title="ホーム" showBackButton={showBackButton} />)
    goOffline()
    const banner = screen.getByTestId("connection-banner")
    const header = screen.getByRole("banner")
    expect(header).toContainElement(banner)
    expect(header.lastElementChild).toBe(banner)
  })
})
