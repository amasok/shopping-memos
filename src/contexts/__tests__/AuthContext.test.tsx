import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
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

import { resetSignIns, signInsOnThisPage } from "@/lib/auth/pageSession"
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
      <span data-testid="user-keys">{Object.keys(user ?? {}).join(",")}</span>
      <button onClick={() => void login()}>login</button>
      <button onClick={() => void logout()}>logout</button>
      <button onClick={() => void logoutAllDevices()}>logout-all</button>
      <button onClick={() => void refresh()}>refresh</button>
    </div>
  )
}

describe("この画面でログイン中になった記録（#299）", () => {
  it("ログイン中になるたびに残し、セッションが切れても消さない", async () => {
    resetSignIns()
    const signedIn = { user: { id: "u1", name: "太郎", email: "a@example.com" }, session: {} }
    state.session = { ...state.session, data: null }
    const tree = () => (
      <AuthProvider>
        <Probe />
      </AuthProvider>
    )
    const view = render(tree())
    await act(async () => {})
    expect(signInsOnThisPage()).toEqual([])
    state.session = { ...state.session, data: signedIn }
    await act(async () => view.rerender(tree()))
    state.session = { ...state.session, data: null }
    await act(async () => view.rerender(tree()))
    expect(signInsOnThisPage()).toEqual(["u1"])
    view.unmount()
    resetSignIns()
  })
})

/** logoutAllDevices の失敗（例外）を受け取る */
function LogoutAllProbe() {
  const { logoutAllDevices } = useAuth()
  return (
    <button onClick={() => void logoutAllDevices().catch(() => state.calls.push("rejected"))}>logout-all-catch</button>
  )
}

/** logout の失敗（例外）を受け取る */
function LogoutProbe() {
  const { logout } = useAuth()
  return <button onClick={() => void logout().catch(() => state.calls.push("rejected"))}>logout-catch</button>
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

  it("セッションに画像の URL があっても user に入れない（#306）", () => {
    const user = { id: "u1", name: "ママ", email: "a@example.com", image: "https://lh3.googleusercontent.com/a" }
    state.session = { data: { user }, isPending: false, error: null }
    renderProbe()
    expect(screen.getByTestId("user-keys").textContent).toBe("id,name,email")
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

describe("オフラインのときのセッションの保持（#62 O9 の D1）", () => {
  const UID = "3f2b8c1e-9a4d-4e6b-8f1a-2c3d4e5f6a7b"
  const NETWORK_ERROR = new TypeError("Failed to fetch")
  const seen: Array<unknown> = []

  function setSession(next: { data: unknown; isPending: boolean; error: unknown }) {
    state.session = { ...next, refetch: state.session.refetch }
  }

  function UserIdentityProbe() {
    const { user } = useAuth()
    seen.push(user)
    return null
  }

  function renderOffline() {
    return render(
      <AuthProvider>
        <Probe />
        <UserIdentityProbe />
      </AuthProvider>
    )
  }

  function storeUser(verifiedAt = Date.now()) {
    localStorage.setItem("lastKnownUser", JSON.stringify({ id: UID, name: "花子", email: "h@example.com", verifiedAt }))
  }

  beforeEach(() => {
    localStorage.clear()
    seen.length = 0
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("ログインを確かめると lastKnownUser に id・name・email と verifiedAt を保存する", () => {
    setSession({ data: { user: { id: UID, name: "花子", email: "h@example.com", image: "https://x/a.png" } }, isPending: false, error: null })
    renderOffline()
    const stored = JSON.parse(localStorage.getItem("lastKnownUser")!)
    expect(Object.keys(stored).sort()).toEqual(["email", "id", "name", "verifiedAt"])
    expect(stored).toMatchObject({ id: UID, name: "花子", email: "h@example.com" })
  })

  it("オフラインで開き直しても lastKnownUser のユーザーとしてログイン中の表示になる", () => {
    storeUser()
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    renderOffline()
    expect(screen.getByTestId("status")).toHaveTextContent("offline")
    expect(screen.getByTestId("user")).toHaveTextContent(`${UID}:花子:h@example.com`)
    expect(screen.getByTestId("loading")).toHaveTextContent("false")
    expect(screen.getByTestId("known")).toHaveTextContent("false")
  })

  it("セッションの取得が 5xx でも offline になる", () => {
    storeUser()
    setSession({ data: null, isPending: false, error: { status: 503 } })
    renderOffline()
    expect(screen.getByTestId("status")).toHaveTextContent("offline")
  })

  it("401 なら lastKnownUser があっても unauthenticated", () => {
    storeUser()
    setSession({ data: null, isPending: false, error: { status: 401 } })
    renderOffline()
    expect(screen.getByTestId("status")).toHaveTextContent("unauthenticated")
    expect(screen.getByTestId("known")).toHaveTextContent("true")
  })

  it("lastKnownUser がなければ offline にならない（ログイン中だけの状態は消さない）", () => {
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    renderOffline()
    expect(screen.getByTestId("status")).toHaveTextContent("unauthenticated")
    expect(screen.getByTestId("user")).toHaveTextContent("none")
    expect(screen.getByTestId("known")).toHaveTextContent("false")
    expect(state.calls).not.toContain("clear")
  })

  it("最後に確かめてから 30 日を過ぎた lastKnownUser では offline にならない", () => {
    storeUser(Date.now() - 30 * 24 * 60 * 60 * 1000 - 60_000)
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    renderOffline()
    expect(screen.getByTestId("status")).toHaveTextContent("unauthenticated")
    expect(screen.getByTestId("user")).toHaveTextContent("none")
  })

  it("形の合わない lastKnownUser では offline にならず、消す", () => {
    localStorage.setItem("lastKnownUser", JSON.stringify({ id: "../evil", name: "x", email: "y", verifiedAt: Date.now() }))
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    renderOffline()
    expect(screen.getByTestId("status")).toHaveTextContent("unauthenticated")
    expect(localStorage.getItem("lastKnownUser")).toBeNull()
  })

  it("消したフラグ（NEXT_PUBLIC_LOCAL_FIRST）が false で残っていても offline になる（#62 O11）", () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_FIRST", "false")
    storeUser()
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    renderOffline()
    expect(screen.getByTestId("status")).toHaveTextContent("offline")
  })

  it("offline の間の取り直しでは loading にならず、user は同じオブジェクトのまま", () => {
    storeUser()
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    const { rerender } = renderOffline()
    const before = seen.at(-1)
    setSession({ data: null, isPending: true, error: null })
    rerender(
      <AuthProvider>
        <Probe />
        <UserIdentityProbe />
      </AuthProvider>
    )
    expect(screen.getByTestId("status")).toHaveTextContent("offline")
    expect(screen.getByTestId("user")).toHaveTextContent(`${UID}:花子:h@example.com`)
    expect(seen.at(-1)).toBe(before)
  })

  it("オンラインに戻るとセッションを取り直してログイン中に戻る", async () => {
    storeUser()
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    const { rerender } = renderOffline()
    await act(async () => {
      window.dispatchEvent(new Event("online"))
    })
    expect(state.calls).toContain("refetch")
    setSession({ data: { user: { id: UID, name: "花子", email: "h@example.com" } }, isPending: false, error: null })
    rerender(
      <AuthProvider>
        <Probe />
        <UserIdentityProbe />
      </AuthProvider>
    )
    expect(screen.getByTestId("status")).toHaveTextContent("authenticated")
  })

  it("前面に戻るとセッションを取り直す", async () => {
    storeUser()
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    renderOffline()
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
    expect(state.calls).toContain("refetch")
  })

  it("ログイン中は online で取り直さない（offline の間だけ）", async () => {
    setSession({ data: { user: { id: UID, name: "花子", email: "h@example.com" } }, isPending: false, error: null })
    renderOffline()
    await act(async () => {
      window.dispatchEvent(new Event("online"))
    })
    expect(state.calls).not.toContain("refetch")
  })

  it("offline の取り直しが 401 になったら unauthenticated", () => {
    storeUser()
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    const { rerender } = renderOffline()
    setSession({ data: null, isPending: false, error: { status: 401 } })
    rerender(
      <AuthProvider>
        <Probe />
        <UserIdentityProbe />
      </AuthProvider>
    )
    expect(screen.getByTestId("status")).toHaveTextContent("unauthenticated")
    expect(screen.getByTestId("user")).toHaveTextContent("none")
  })

  it("ログアウトが成功したら lastKnownUser を消す", async () => {
    setSession({ data: { user: { id: UID, name: "花子", email: "h@example.com" } }, isPending: false, error: null })
    renderOffline()
    expect(localStorage.getItem("lastKnownUser")).not.toBeNull()
    await act(async () => screen.getByText("logout").click())
    expect(localStorage.getItem("lastKnownUser")).toBeNull()
  })

  it("ログアウトの API がエラーを返したら lastKnownUser を残し、ホームに移らず例外にする", async () => {
    state.signOut.mockImplementation(async () => ({ error: { status: 500 } }) as never)
    setSession({ data: { user: { id: UID, name: "花子", email: "h@example.com" } }, isPending: false, error: null })
    render(
      <AuthProvider>
        <LogoutProbe />
      </AuthProvider>
    )
    await act(async () => screen.getByText("logout-catch").click())
    expect(localStorage.getItem("lastKnownUser")).not.toBeNull()
    expect(state.calls).toContain("rejected")
    expect(assign).not.toHaveBeenCalled()
  })

  it("すべての端末からのログアウトが成功したら lastKnownUser を消し、失敗したら残す", async () => {
    setSession({ data: { user: { id: UID, name: "花子", email: "h@example.com" } }, isPending: false, error: null })
    state.revokeSessions.mockImplementation(async () => ({ error: { status: 500 } }) as never)
    const { unmount } = render(
      <AuthProvider>
        <LogoutAllProbe />
      </AuthProvider>
    )
    await act(async () => screen.getByText("logout-all-catch").click())
    expect(localStorage.getItem("lastKnownUser")).not.toBeNull()
    unmount()
    state.revokeSessions.mockImplementation(async () => undefined as never)
    renderOffline()
    await act(async () => screen.getByText("logout-all").click())
    expect(localStorage.getItem("lastKnownUser")).toBeNull()
  })
})
