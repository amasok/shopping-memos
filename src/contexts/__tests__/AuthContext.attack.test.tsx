import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, act, waitFor } from "@testing-library/react"
import { StrictMode } from "react"
import { flushPromises } from "@/test/settle"

/**
 * AuthContext の "offline" の状態遷移・改ざん・時計（#62 O9 段階 1。壊しにいく側）
 */
const state = vi.hoisted(() => ({
  session: { data: null, isPending: false, error: null } as {
    data: unknown
    isPending: boolean
    error: unknown
    refetch?: () => Promise<void>
  },
  signOut: vi.fn(async (): Promise<unknown> => undefined),
  revokeSessions: vi.fn(async (): Promise<unknown> => undefined),
  refetch: vi.fn(async () => {}),
  assignedWith: [] as Array<string | null>,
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
  clearLoginScopedState: () => {},
}))

import { AuthProvider, useAuth, type User } from "../AuthContext"

const UID = "3f2b8c1e-9a4d-4e6b-8f1a-2c3d4e5f6a7b"
const OTHER = "99999999-aaaa-bbbb-cccc-dddddddddddd"
const NETWORK_ERROR = new TypeError("Failed to fetch")
const DAY = 24 * 60 * 60 * 1000
const FIXED_NOW = 1_800_000_000_000
const seen: Array<User | null> = []

function setSession(next: { data: unknown; isPending: boolean; error: unknown }) {
  state.session = { ...next, refetch: state.refetch }
}
const sessionOf = (id: string, name = "花子") => ({ user: { id, name, email: `${id.slice(0, 4)}@example.com` } })

function Probe() {
  const { user, status, logout, logoutAllDevices } = useAuth()
  seen.push(user)
  return (
    <div>
      <span data-testid="status">{status}</span>
      <span data-testid="user">{user ? `${user.id}:${user.name}` : "none"}</span>
      <button onClick={() => void logout().catch(() => {})}>logout</button>
      <button onClick={() => void logoutAllDevices().catch(() => {})}>logout-all</button>
    </div>
  )
}
const ui = () => (
  <AuthProvider>
    <Probe />
  </AuthProvider>
)
const storeUser = (over: Record<string, unknown> = {}) =>
  localStorage.setItem("lastKnownUser", JSON.stringify({ id: UID, name: "花子", email: "h@example.com", verifiedAt: Date.now(), ...over }))
const status = () => screen.getByTestId("status").textContent
const userText = () => screen.getByTestId("user").textContent

beforeEach(() => {
  localStorage.clear()
  seen.length = 0
  state.refetch.mockClear()
  state.signOut.mockReset().mockResolvedValue(undefined)
  state.revokeSessions.mockReset().mockResolvedValue(undefined)
  state.assignedWith = []
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...window.location, pathname: "/", search: "", assign: vi.fn(() => state.assignedWith.push(localStorage.getItem("lastKnownUser"))) },
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe("セッションの取得のエラーの種類", () => {
  it.each([
    ["通信のエラー（status なし）", NETWORK_ERROR, "offline"],
    ["status 0", { status: 0 }, "offline"],
    ["500", { status: 500 }, "offline"],
    ["502", { status: 502 }, "offline"],
    ["429", { status: 429 }, "offline"],
    ["403", { status: 403 }, "offline"],
    ["404", { status: 404 }, "offline"],
    ["401", { status: 401 }, "unauthenticated"],
  ])("%s のとき lastKnownUser があれば %s", (_label, error, expected) => {
    storeUser()
    setSession({ data: null, isPending: false, error })
    render(ui())
    expect(status()).toBe(expected)
    expect(userText()).toBe(expected === "offline" ? `${UID}:花子` : "none")
  })

  it("エラーなしでユーザーなし（ログアウト済み）は lastKnownUser があっても unauthenticated", () => {
    storeUser()
    setSession({ data: null, isPending: false, error: null })
    render(ui())
    expect(status()).toBe("unauthenticated")
  })
})

describe("30 日の境界", () => {
  it("ちょうど 30 日前は offline、1ms 超えると unauthenticated（記録は消さない）", () => {
    vi.spyOn(Date, "now").mockReturnValue(FIXED_NOW)
    storeUser({ verifiedAt: FIXED_NOW - 30 * DAY })
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    const first = render(ui())
    expect(status()).toBe("offline")
    first.unmount()

    storeUser({ verifiedAt: FIXED_NOW - 30 * DAY - 1 })
    render(ui())
    expect(status()).toBe("unauthenticated")
    expect(localStorage.getItem("lastKnownUser")).not.toBeNull()
  })

  it("時計が 5 分を超えて戻っている（verifiedAt が未来）とき offline にしない", () => {
    vi.spyOn(Date, "now").mockReturnValue(FIXED_NOW)
    storeUser({ verifiedAt: FIXED_NOW + 5 * 60_000 + 1 })
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    render(ui())
    expect(status()).toBe("unauthenticated")
  })

  it("ログイン中の確認のたびに verifiedAt を今に書き直す（古い時刻のままにしない）", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(FIXED_NOW)
    setSession({ data: sessionOf(UID), isPending: false, error: null })
    const { rerender } = render(ui())
    expect(JSON.parse(localStorage.getItem("lastKnownUser")!).verifiedAt).toBe(FIXED_NOW)
    now.mockReturnValue(FIXED_NOW + 10 * DAY)
    setSession({ data: sessionOf(UID), isPending: false, error: null }) // 取り直しで新しい data
    rerender(ui())
    expect(JSON.parse(localStorage.getItem("lastKnownUser")!).verifiedAt).toBe(FIXED_NOW + 10 * DAY)
  })
})

describe("lastKnownUser の改ざん", () => {
  it.each([
    ["パスを含む id", { id: "../../x" }],
    ["改行を含む id", { id: `${UID}\n` }],
    ["65 文字の id", { id: "a".repeat(65) }],
    ["id が数値", { id: 1 }],
    ["verifiedAt がない", { verifiedAt: undefined }],
    ["name が配列", { name: ["x"] }],
  ])("%s なら offline にならず、記録を消す", (_label, over) => {
    storeUser(over)
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    render(ui())
    expect(status()).toBe("unauthenticated")
    expect(userText()).toBe("none")
    expect(localStorage.getItem("lastKnownUser")).toBeNull()
  })

  it("JSON でない値でも例外にならず unauthenticated", () => {
    localStorage.setItem("lastKnownUser", "{broken")
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    expect(() => render(ui())).not.toThrow()
    expect(status()).toBe("unauthenticated")
  })

  it("localStorage が読めなくても（getItem が例外）例外にならず unauthenticated", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError")
    })
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    expect(() => render(ui())).not.toThrow()
    expect(status()).toBe("unauthenticated")
  })

  it("localStorage に書けなくても（容量超過）ログイン中の表示は変わらない", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError")
    })
    setSession({ data: sessionOf(UID), isPending: false, error: null })
    expect(() => render(ui())).not.toThrow()
    expect(status()).toBe("authenticated")
  })

  it("保存の形が断られたユーザー B（name が 201 文字）が offline で、前のユーザー A として出ない", () => {
    storeUser() // A
    setSession({ data: sessionOf(OTHER, "x".repeat(201)), isPending: false, error: null }) // B がログイン
    const { rerender } = render(ui())
    expect(status()).toBe("authenticated")
    setSession({ data: null, isPending: false, error: NETWORK_ERROR }) // その後オフライン
    rerender(ui())
    expect(userText()).not.toContain(UID)
  })
})

describe("offline の遷移", () => {
  it("offline → 取り直し中 → またエラー → 取り直し中 → エラー、のあいだ loading にならず user は同じオブジェクト", () => {
    storeUser()
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    const { rerender } = render(ui())
    const first = seen.at(-1)
    expect(first).not.toBeNull()
    const statuses: Array<string | null> = []
    for (const step of [
      { data: null, isPending: true, error: null },
      { data: null, isPending: false, error: { status: 503 } },
      { data: null, isPending: true, error: null },
      { data: null, isPending: false, error: NETWORK_ERROR },
    ]) {
      setSession(step)
      rerender(ui())
      statuses.push(status())
      expect(seen.at(-1)).toBe(first)
    }
    expect(statuses).toEqual(["offline", "offline", "offline", "offline"])
  })

  it("offline のあいだに別のタブが lastKnownUser を消しても、取り直し中の表示は保つ（取り直しの結果で決まる）", () => {
    storeUser()
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    const { rerender } = render(ui())
    localStorage.removeItem("lastKnownUser")
    setSession({ data: null, isPending: true, error: null })
    rerender(ui())
    expect(status()).toBe("offline")
    setSession({ data: null, isPending: false, error: { status: 401 } })
    rerender(ui())
    expect(status()).toBe("unauthenticated")
    expect(userText()).toBe("none")
  })

  it("offline → 取り直しがユーザーを返す → またオフライン、で前の offline のユーザーではなく今の lastKnownUser が出る", async () => {
    storeUser() // A
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    const { rerender } = render(ui())
    expect(userText()).toBe(`${UID}:花子`)
    setSession({ data: sessionOf(OTHER, "次郎"), isPending: false, error: null }) // 別のユーザーでログインし直した
    rerender(ui())
    expect(status()).toBe("authenticated")
    expect(userText()).toBe(`${OTHER}:次郎`)
    // 前のユーザーの後始末を終えてから lastKnownUser が新しいユーザーになる（#62 O9 段階 3 の D2）
    await waitFor(() => expect(JSON.parse(localStorage.getItem("lastKnownUser")!).id).toBe(OTHER))
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    rerender(ui())
    expect(status()).toBe("offline")
    expect(userText()).toBe(`${OTHER}:次郎`)
  })

  it("offline → authenticated → 401 で、前の offline のユーザーが残らない", () => {
    storeUser()
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    const { rerender } = render(ui())
    setSession({ data: sessionOf(UID), isPending: false, error: null })
    rerender(ui())
    setSession({ data: null, isPending: false, error: { status: 401 } })
    rerender(ui())
    expect(status()).toBe("unauthenticated")
    expect(userText()).toBe("none")
  })

  it("取り直しの最初の描画（isPending）でユーザーがなく offline の保持もないときは loading", () => {
    storeUser()
    setSession({ data: null, isPending: true, error: null })
    render(ui())
    expect(status()).toBe("loading")
  })

  it("ログイン中の user は、同じ値の data が新しいオブジェクトで返っても同じオブジェクトのまま（同期エンジンを作り直さない）", () => {
    setSession({ data: sessionOf(UID), isPending: false, error: null })
    const { rerender } = render(ui())
    const first = seen.at(-1)
    for (let i = 0; i < 5; i++) {
      setSession({ data: sessionOf(UID), isPending: false, error: null })
      rerender(ui())
      expect(seen.at(-1)).toBe(first)
    }
  })

  it("StrictMode でも offline のユーザーを出し、user が描画のたびに変わらない", () => {
    storeUser()
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    const { rerender } = render(<StrictMode>{ui()}</StrictMode>)
    expect(status()).toBe("offline")
    const first = seen.at(-1)
    rerender(<StrictMode>{ui()}</StrictMode>)
    expect(seen.at(-1)).toBe(first)
  })

  it("ログイン中に取り直しがエラーになっても（data が残る）authenticated のまま", () => {
    setSession({ data: sessionOf(UID), isPending: false, error: NETWORK_ERROR })
    render(ui())
    expect(status()).toBe("authenticated")
  })
})

describe("取り直しのきっかけ", () => {
  it("online イベント 1 回につき取り直しは 1 回（描画をまたいでも listener が重ならない）", async () => {
    storeUser()
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    const { rerender } = render(ui())
    for (let i = 0; i < 4; i++) rerender(ui())
    await act(async () => {
      window.dispatchEvent(new Event("online"))
    })
    expect(state.refetch).toHaveBeenCalledTimes(1)
  })

  it("画面が隠れたとき（visibilityState が hidden）は取り直さない", async () => {
    storeUser()
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    render(ui())
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
    expect(state.refetch).not.toHaveBeenCalled()
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
  })

  it("アンマウント後と、offline でないとき（unauthenticated・authenticated）は online でも取り直さない", async () => {
    storeUser()
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    const mounted = render(ui())
    mounted.unmount()
    setSession({ data: null, isPending: false, error: { status: 401 } })
    render(ui())
    await act(async () => {
      window.dispatchEvent(new Event("online"))
      document.dispatchEvent(new Event("visibilitychange"))
    })
    expect(state.refetch).not.toHaveBeenCalled()
  })

  it("refetch が失敗しても（reject）未処理の例外にならない", async () => {
    storeUser()
    const unhandled = vi.fn()
    process.on("unhandledRejection", unhandled)
    state.refetch.mockRejectedValue(new Error("network"))
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    render(ui())
    await act(async () => {
      window.dispatchEvent(new Event("online"))
    })
    expect(state.refetch).toHaveBeenCalled()
    // 未処理の拒否は、Promise の続きがなくなったときに知らされる
    await flushPromises()
    process.off("unhandledRejection", unhandled)
    expect(unhandled).not.toHaveBeenCalled()
  })
})

describe("ログアウトと lastKnownUser", () => {
  const signedIn = () => setSession({ data: sessionOf(UID), isPending: false, error: null })

  it("ログアウトの API が成功してから lastKnownUser を消し、そのあとにホームへ移る", async () => {
    signedIn()
    render(ui())
    await act(async () => {
      screen.getByText("logout").click()
    })
    expect(state.assignedWith).toEqual([null]) // assign を呼んだ時点で、記録は消えている
  })

  it("signOut が通信のエラーで reject したら lastKnownUser を残し、ホームへ移らない", async () => {
    signedIn()
    state.signOut.mockRejectedValue(NETWORK_ERROR)
    render(ui())
    await act(async () => {
      screen.getByText("logout").click()
    })
    expect(localStorage.getItem("lastKnownUser")).not.toBeNull()
    expect(state.assignedWith).toEqual([])
  })

  it("revokeSessions が reject したら lastKnownUser を残す", async () => {
    signedIn()
    state.revokeSessions.mockRejectedValue(NETWORK_ERROR)
    render(ui())
    await act(async () => {
      screen.getByText("logout-all").click()
    })
    expect(localStorage.getItem("lastKnownUser")).not.toBeNull()
  })

  it.each([401, 500, 429])("signOut が %s を返したら lastKnownUser を残す", async (code) => {
    signedIn()
    state.signOut.mockResolvedValue({ error: { status: code } })
    render(ui())
    await act(async () => {
      screen.getByText("logout").click()
    })
    expect(localStorage.getItem("lastKnownUser")).not.toBeNull()
  })

  it("offline の間にログアウトを呼んでも（通信のエラーの reject）offline のまま、記録を残す", async () => {
    storeUser()
    setSession({ data: null, isPending: false, error: NETWORK_ERROR })
    state.signOut.mockRejectedValue(NETWORK_ERROR)
    render(ui())
    await act(async () => {
      screen.getByText("logout").click()
    })
    expect(localStorage.getItem("lastKnownUser")).not.toBeNull()
    expect(status()).toBe("offline")
  })
})
