import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { act, fireEvent, render, screen } from "@testing-library/react"

/**
 * セッション切れの知らせ（#62 O9 の D2。tasks 3.3）
 */
const state = vi.hoisted(() => ({
  syncOnline: true,
  sessionExpired: false,
  status: "authenticated" as string,
  user: { id: "u1" } as { id: string } | null,
  expiredUserId: null as string | null,
  isMergeCompleted: true,
  login: vi.fn(async () => {}),
  discardExpiredUser: vi.fn(async () => {}),
}))

vi.mock("@/contexts/SyncContext", () => ({
  useSync: () => ({ isOnline: state.syncOnline, sessionExpired: state.sessionExpired }),
}))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: state.user,
    status: state.status,
    expiredUserId: state.expiredUserId,
    login: state.login,
    discardExpiredUser: state.discardExpiredUser,
  }),
}))
vi.mock("@/contexts/DataMergeContext", () => ({ useDataMerge: () => ({ isMergeCompleted: state.isMergeCompleted }) }))

import { ConnectionBanner, OFFLINE_BANNER_TEXT, SESSION_EXPIRED_TEXT } from "../ConnectionBanner"

function setNavigatorOnline(value: boolean) {
  Object.defineProperty(navigator, "onLine", { configurable: true, get: () => value })
}

beforeEach(() => {
  state.syncOnline = true
  state.sessionExpired = false
  state.status = "authenticated"
  state.user = { id: "u1" }
  state.expiredUserId = null
  state.isMergeCompleted = true
  state.login.mockClear()
  state.discardExpiredUser.mockClear()
  setNavigatorOnline(true)
  vi.stubEnv("NEXT_PUBLIC_LOCAL_FIRST", "true")
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true
  }
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false
  }
})

afterEach(() => {
  vi.unstubAllEnvs()
  setNavigatorOnline(true)
})

function guestWithExpired() {
  state.status = "unauthenticated"
  state.user = null
  state.expiredUserId = "u1"
}

describe("セッション切れの知らせ", () => {
  it("同期が 401 になると再ログインの知らせを出す（ログイン中の知らせには消すがない）", () => {
    state.sessionExpired = true
    render(<ConnectionBanner />)
    expect(screen.getByRole("status")).toHaveTextContent(SESSION_EXPIRED_TEXT)
    expect(SESSION_EXPIRED_TEXT).toBe("ログインの有効期限が切れました")
    fireEvent.click(screen.getByTestId("session-expired-login"))
    expect(state.login).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId("session-expired-discard")).toBeNull()
  })

  it("フラグが false（drain モード）でもセッション切れの知らせを出す", () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_FIRST", "false")
    state.sessionExpired = true
    render(<ConnectionBanner />)
    expect(screen.getByTestId("session-expired-banner")).toHaveTextContent(SESSION_EXPIRED_TEXT)
  })

  it("セッション切れとオフラインが両方当たるとセッション切れだけを出す", () => {
    state.sessionExpired = true
    state.syncOnline = false
    setNavigatorOnline(false)
    render(<ConnectionBanner />)
    expect(screen.getAllByRole("status")).toHaveLength(1)
    expect(screen.getByRole("status")).toHaveTextContent(SESSION_EXPIRED_TEXT)
    expect(screen.queryByText(OFFLINE_BANNER_TEXT)).toBeNull()
  })

  it("セッションがなく未送信の変更を残したら、ゲストの表示に再ログインと消すを出す", () => {
    guestWithExpired()
    vi.stubEnv("NEXT_PUBLIC_LOCAL_FIRST", "false")
    render(<ConnectionBanner />)
    expect(screen.getByRole("status")).toHaveTextContent(SESSION_EXPIRED_TEXT)
    expect(screen.getByTestId("session-expired-login")).toBeInTheDocument()
    expect(screen.getByTestId("session-expired-discard")).toBeInTheDocument()
  })

  it("消すを押して確かめると前の人のデータを消す", async () => {
    guestWithExpired()
    render(<ConnectionBanner />)
    fireEvent.click(screen.getByTestId("session-expired-discard"))
    expect(screen.getByText("送っていない変更を捨てますか")).toBeInTheDocument()
    expect(screen.getByText("前にログインしていた人の、送っていない変更を捨てます。元に戻せません。")).toBeInTheDocument()
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "捨てる" })))
    expect(state.discardExpiredUser).toHaveBeenCalledTimes(1)
  })

  it("消すの確認でやめると何も消さず、知らせも出たまま", () => {
    guestWithExpired()
    render(<ConnectionBanner />)
    fireEvent.click(screen.getByTestId("session-expired-discard"))
    fireEvent.click(screen.getByRole("button", { name: "キャンセル" }))
    expect(state.discardExpiredUser).not.toHaveBeenCalled()
    expect(screen.queryByText("送っていない変更を捨てますか")).toBeNull()
    expect(screen.getByTestId("session-expired-banner")).toBeInTheDocument()
  })

  it("ログイン中は前のユーザーの知らせを出さない（同期が 401 でなければ）", () => {
    state.expiredUserId = "u0"
    render(<ConnectionBanner />)
    expect(screen.queryByTestId("session-expired-banner")).toBeNull()
  })
})
