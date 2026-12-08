import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, act } from "@testing-library/react"

/**
 * AuthContext（#61 A3a 4.1）: Better Auth の useSession を包み、status・login・logout を出す
 */
const state = vi.hoisted(() => ({
  session: { data: null, isPending: false, error: null } as {
    data: unknown
    isPending: boolean
    error: unknown
    refetch?: () => Promise<void>
  },
  signOut: vi.fn(async () => {}),
  revokeSessions: vi.fn(async () => {}),
  calls: [] as string[],
}))

vi.mock("@/infrastructure/auth/client", () => ({
  authClient: {
    useSession: () => state.session,
    signOut: state.signOut,
    revokeSessions: state.revokeSessions,
  },
}))
vi.mock("@/lib/db/guestData", () => ({
  ensureGuestDataMigrated: async () => true,
  clearLoginScopedState: () => state.calls.push("clear"),
}))

import { AuthProvider, useAuth } from "../AuthContext"

let assign: ReturnType<typeof vi.fn>

beforeEach(() => {
  state.calls = []
  state.signOut.mockReset().mockImplementation(async () => {
    state.calls.push("signOut")
  })
  state.revokeSessions.mockReset().mockImplementation(async () => {
    state.calls.push("revokeSessions")
  })
  state.session.refetch = vi.fn(async () => {
    state.calls.push("refetch")
  })
  assign = vi.fn((url: string) => state.calls.push(`assign:${url}`))
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...window.location, pathname: "/lists/abc", search: "?tab=1", assign },
  })
})

function Probe() {
  const { user, status, isLoading, sessionKnown, login, logout, logoutAllDevices, refresh } = useAuth()
  return (
    <div>
      <span data-testid="status">{status}</span>
      <span data-testid="loading">{String(isLoading)}</span>
      <span data-testid="known">{String(sessionKnown)}</span>
      <span data-testid="user">{user ? `${user.id}:${user.name}:${user.email}` : "none"}</span>
      <button onClick={() => void login()}>login</button>
      <button onClick={() => void logout()}>logout</button>
      <button onClick={() => void logoutAllDevices()}>logout-all</button>
      <button onClick={() => void refresh()}>refresh</button>
    </div>
  )
}

/** logoutAllDevices の失敗（例外）を受け取る */
function LogoutAllProbe() {
  const { logoutAllDevices } = useAuth()
  return (
    <button onClick={() => void logoutAllDevices().catch(() => state.calls.push("rejected"))}>logout-all-catch</button>
  )
}

function renderProbe() {
  return render(
    <AuthProvider>
      <Probe />
    </AuthProvider>
  )
}

describe("AuthContext", () => {
  it("読み込み中は loading", () => {
    state.session = { data: null, isPending: true, error: null }
    renderProbe()
    expect(screen.getByTestId("status")).toHaveTextContent("loading")
    expect(screen.getByTestId("loading")).toHaveTextContent("true")
  })

  it("セッションがあれば authenticated で、ユーザーを出す（name が空なら ''）", () => {
    state.session = { data: { user: { id: "u1", name: null, email: "a@example.com", image: null } }, isPending: false, error: null }
    renderProbe()
    expect(screen.getByTestId("status")).toHaveTextContent("authenticated")
    expect(screen.getByTestId("user")).toHaveTextContent("u1::a@example.com")
  })

  it("セッションがなければ unauthenticated", () => {
    state.session = { data: null, isPending: false, error: null }
    renderProbe()
    expect(screen.getByTestId("status")).toHaveTextContent("unauthenticated")
    expect(screen.getByTestId("user")).toHaveTextContent("none")
  })

  it.each([
    ["通信のエラー（ページを離れるときに切れた通信・オフライン）", new TypeError("Failed to fetch")],
    ["サーバーのエラー", { status: 500 }],
    ["rate limit", { status: 429 }],
  ])(
    "%sでセッションがわからないときは、ゲストとして出し（読み込み中で止めない）、sessionKnown は false",
    (_label, error) => {
      state.session = { data: null, isPending: false, error }
      renderProbe()
      expect(screen.getByTestId("status")).toHaveTextContent("unauthenticated")
      expect(screen.getByTestId("loading")).toHaveTextContent("false")
      expect(screen.getByTestId("known")).toHaveTextContent("false")
    }
  )

  it("401 ならログインしていないことが確か（sessionKnown は true）", () => {
    state.session = { data: null, isPending: false, error: { status: 401 } }
    renderProbe()
    expect(screen.getByTestId("status")).toHaveTextContent("unauthenticated")
    expect(screen.getByTestId("known")).toHaveTextContent("true")
  })

  it("正常な応答でセッションがなければ、ログインしていないことが確か", () => {
    state.session = { data: null, isPending: false, error: null }
    renderProbe()
    expect(screen.getByTestId("known")).toHaveTextContent("true")
  })

  it("読み込み中は sessionKnown は false", () => {
    state.session = { data: null, isPending: true, error: null }
    renderProbe()
    expect(screen.getByTestId("known")).toHaveTextContent("false")
  })

  it("ログイン中に取り直しがエラーになっても、前のセッションのまま authenticated", () => {
    state.session = { data: { user: { id: "u1", name: "A", email: "a@example.com" } }, isPending: false, error: { status: 500 } }
    renderProbe()
    expect(screen.getByTestId("status")).toHaveTextContent("authenticated")
    expect(screen.getByTestId("known")).toHaveTextContent("true")
  })

  it("すべての端末からログアウトすると、この端末はゲストに戻る（ログイン中だけの状態を消し、すべてのセッションを無効にし、ホームを読み込み直す）", async () => {
    state.session = { ...state.session, data: { user: { id: "u1", name: "A", email: "a@example.com" } }, isPending: false, error: null }
    renderProbe()
    await act(async () => screen.getByText("logout-all").click())
    expect(state.calls).toEqual(["clear", "revokeSessions", "assign:/"])
  })

  it("すべての端末からログアウトに失敗したら（サーバーがエラーを返す）、ホームに移らず、例外にする", async () => {
    state.session = { ...state.session, data: { user: { id: "u1", name: "A", email: "a@example.com" } }, isPending: false, error: null }
    state.revokeSessions.mockImplementation(async () => {
      state.calls.push("revokeSessions")
      return { data: null, error: { status: 500 } } as never
    })
    render(
      <AuthProvider>
        <LogoutAllProbe />
      </AuthProvider>
    )
    await act(async () => screen.getByText("logout-all-catch").click())
    expect(state.calls).toEqual(["clear", "revokeSessions", "rejected"])
  })

  it("すべての端末からログアウトの通信が切れたら、ホームに移らず、例外にする", async () => {
    state.session = { ...state.session, data: { user: { id: "u1", name: "A", email: "a@example.com" } }, isPending: false, error: null }
    state.revokeSessions.mockImplementation(async () => {
      throw new TypeError("Failed to fetch")
    })
    render(
      <AuthProvider>
        <LogoutAllProbe />
      </AuthProvider>
    )
    await act(async () => screen.getByText("logout-all-catch").click())
    expect(state.calls).toEqual(["clear", "rejected"])
    expect(assign).not.toHaveBeenCalled()
  })

  it("refresh はセッションを取り直す（表示名を保存した後に使う）", async () => {
    state.session = { ...state.session, data: { user: { id: "u1", name: "", email: "a@example.com" } }, isPending: false, error: null }
    renderProbe()
    await act(async () => screen.getByText("refresh").click())
    expect(state.calls).toEqual(["refetch"])
  })

  it("login はログイン画面へ移り、今いる画面を戻り先にする", async () => {
    state.session = { data: null, isPending: false, error: null }
    renderProbe()
    await act(async () => screen.getByText("login").click())
    expect(assign).toHaveBeenCalledWith("/login?callbackUrl=%2Flists%2Fabc%3Ftab%3D1")
  })

  it("ログアウトするとゲストに戻り、保護されたデータが見えない（ログイン中だけの状態を消し、signOut して、ホームを読み込み直す）", async () => {
    state.session = { data: { user: { id: "u1", name: "A", email: "a@example.com" } }, isPending: false, error: null }
    renderProbe()
    await act(async () => screen.getByText("logout").click())
    expect(state.calls).toEqual(["clear", "signOut", "assign:/"])
  })
})

describe("sessionCreatedAt（#61 A5 4.1）", () => {
  function CreatedAtProbe() {
    const { sessionCreatedAt } = useAuth()
    return <span data-testid="created">{sessionCreatedAt ? sessionCreatedAt.toISOString() : "none"}</span>
  }

  it("セッションを作った時刻を Date で出す（JSON の文字列でも）", () => {
    state.session = {
      ...state.session,
      data: {
        user: { id: "u1", name: "ママ", email: "mama@example.com" },
        session: { createdAt: "2026-12-08T00:00:00.000Z" },
      },
      isPending: false,
      error: null,
    }
    render(
      <AuthProvider>
        <CreatedAtProbe />
      </AuthProvider>
    )
    expect(screen.getByTestId("created")).toHaveTextContent("2026-12-08T00:00:00.000Z")
  })

  it("ログインしていなければ null", () => {
    state.session = { ...state.session, data: null, isPending: false, error: null }
    render(
      <AuthProvider>
        <CreatedAtProbe />
      </AuthProvider>
    )
    expect(screen.getByTestId("created")).toHaveTextContent("none")
  })
})
