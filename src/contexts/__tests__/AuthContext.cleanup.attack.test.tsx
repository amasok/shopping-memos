import "fake-indexeddb/auto"
import Dexie from "dexie"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, screen, waitFor } from "@testing-library/react"
import { useSyncExternalStore } from "react"
import { deleteUserDb, getUserDb, userDbName } from "@/lib/db/userDb"
import type { SyncQueueItem } from "@/lib/db"
import type { DataKey } from "@/modules/e2ee/domain/crypto"

/**
 * ログアウト・違うユーザー・セッション切れを壊しにいくテスト（#62 O9 段階 3）
 */
type Session = { data: unknown; isPending: boolean; error: unknown }

const state = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  return {
    session: { data: null, isPending: false, error: null } as Session,
    listeners,
    setSession(next: Session) {
      this.session = next
      listeners.forEach((l) => l())
    },
    signOut: vi.fn(async (): Promise<unknown> => undefined),
    revokeSessions: vi.fn(async (): Promise<unknown> => undefined),
    cleanupCalls: [] as string[],
    /** 後始末の入り口で待たせる（途中の状態の変化を作る） */
    gate: null as Promise<void> | null,
    cleanupFail: null as Error | null,
  }
})

function useMockSession() {
  const session = useSyncExternalStore(
    (listener) => {
      state.listeners.add(listener)
      return () => state.listeners.delete(listener)
    },
    () => state.session
  )
  return { ...session, refetch: async () => {} }
}

vi.mock("@/infrastructure/auth/client", () => ({
  authClient: {
    useSession: () => useMockSession(),
    signOut: () => state.signOut(),
    revokeSessions: () => state.revokeSessions(),
  },
}))
vi.mock("@/lib/db/guestData", () => ({
  ensureGuestDataMigrated: async () => true,
  clearLoginScopedState: () => {},
}))
/** AuthContext が呼ぶ、端末の DB を読み書きする関数。判定と後始末の列が全部終わるのを待つために数える */
const work = await vi.hoisted(async () => (await import("@/test/settle")).trackWork())
vi.mock("@/lib/auth/deviceCleanup", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/deviceCleanup")>()
  return {
    ...actual,
    cleanupUserDevice: work.track(async (userId: string, options: { abortIf?: () => boolean } = {}) => {
      state.cleanupCalls.push(userId)
      if (state.gate) await state.gate
      if (state.cleanupFail) throw state.cleanupFail
      return actual.cleanupUserDevice(userId, { ...options, locks: null, timeoutMs: 200 })
    }),
    retryPendingUserDbDeletion: work.track(actual.retryPendingUserDbDeletion),
    userDbExists: work.track(actual.userDbExists),
    countQueue: work.track(actual.countQueue),
    hasResetCopy: work.track(actual.hasResetCopy),
    lockUserDevice: work.track(actual.lockUserDevice),
  }
})

import { AuthProvider, UnsentChangesError, useAuth } from "../AuthContext"
import { PENDING_USER_DB_DELETION_KEY } from "@/lib/auth/deviceCleanup"

const A = "user-a"
const B = "user-b"
const sessionOf = (id: string, name = id) => ({ user: { id, name, email: `${id}@example.com` } })

function op(id: string, status: SyncQueueItem["status"] = "pending"): SyncQueueItem {
  return { id, seq: 1, entity: "item", entityId: `e-${id}`, type: "create", clientTime: new Date().toISOString(), retryCount: 0, status }
}

function storeKnown(id: string, name = id) {
  localStorage.setItem("lastKnownUser", JSON.stringify({ id, name, email: `${id}@example.com`, verifiedAt: Date.now() }))
}
const known = () => {
  const raw = localStorage.getItem("lastKnownUser")
  return raw ? (JSON.parse(raw) as { id: string; name: string }) : null
}

let assign: ReturnType<typeof vi.fn>
const outcomes: string[] = []

function Probe() {
  const { status, expiredUserId, logout, discardExpiredUser } = useAuth()
  const run = (label: string, fn: () => Promise<void>) => () => {
    fn().then(
      () => outcomes.push(`${label}:ok`),
      (error) => outcomes.push(`${label}:${error instanceof UnsentChangesError ? `unsent-${error.count}` : "error"}`)
    )
  }
  return (
    <div>
      <span data-testid="status">{status}</span>
      <span data-testid="expired">{expiredUserId ?? "none"}</span>
      <button onClick={run("logout", () => logout())}>logout</button>
      <button onClick={run("logout", () => logout({ discard: true }))}>logout-discard</button>
      <button onClick={run("discard", () => discardExpiredUser())}>discard-expired</button>
    </div>
  )
}
const renderProbe = () =>
  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>
  )
const exists = (id: string) => Dexie.exists(userDbName(id))
/** 判定と後始末の列が空になるまで */
const settle = () => act(() => work.idle())

beforeEach(() => {
  localStorage.clear()
  outcomes.length = 0
  state.cleanupCalls = []
  state.gate = null
  state.cleanupFail = null
  state.session = { data: null, isPending: false, error: null }
  state.signOut.mockReset().mockImplementation(async () => {
    state.setSession({ data: null, isPending: false, error: null })
    return undefined
  })
  state.revokeSessions.mockReset().mockResolvedValue(undefined)
  vi.stubGlobal("caches", { delete: vi.fn(async () => true) })
  assign = vi.fn()
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...window.location, pathname: "/", search: "", assign },
  })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await deleteUserDb(A)
  await deleteUserDb(B)
})

describe("ログアウトの攻撃", () => {
  it("未送信の数えが IndexedDB のエラーで失敗したら、サーバーにも送らずログアウトの例外にする", async () => {
    state.session = { data: sessionOf(A), isPending: false, error: null }
    renderProbe()
    const { getUserDb: real } = await import("@/lib/db/userDb")
    // DB を開けない状態を作る: userDb を壊れた名前で置き換える代わりに、別の接続で version を上げて VersionError にする
    real(A).close()
    await new Promise<void>((resolve, reject) => {
      const r = indexedDB.open(userDbName(A), 9999)
      r.onsuccess = () => {
        r.result.close()
        resolve()
      }
      r.onerror = () => reject(r.error)
    })
    await act(async () => screen.getByText("logout").click())
    await waitFor(() => expect(outcomes).toHaveLength(1))
    expect(outcomes[0]).toBe("logout:error")
    expect(state.signOut).not.toHaveBeenCalled()
    expect(assign).not.toHaveBeenCalled()
  })

  it("端末の後始末が失敗してログアウトが失敗で返っても、そのあとのセッションの確かめ（名前の更新）は止まらない", async () => {
    state.session = { data: sessionOf(A, "旧"), isPending: false, error: null }
    renderProbe()
    state.cleanupFail = new Error("cleanup failed")
    await act(async () => screen.getByText("logout-discard").click())
    await waitFor(() => expect(outcomes).toEqual(["logout:error"]))
    state.cleanupFail = null

    // サーバーのセッションは切れたが端末にユーザーが残った。同じユーザーが入り直したら、lastKnownUser を更新できること
    act(() => state.setSession({ data: sessionOf(A, "新"), isPending: false, error: null }))
    await waitFor(() => expect(known()?.name).toBe("新"))
  })

  it("ログアウトを続けて 2 回押しても、端末の後始末が壊れず DB は消え、ホームへ移る", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    state.session = { data: sessionOf(A), isPending: false, error: null }
    renderProbe()
    await act(async () => {
      screen.getByText("logout-discard").click()
      screen.getByText("logout-discard").click()
    })
    await waitFor(() => expect(outcomes).toHaveLength(2))
    expect(await exists(A)).toBe(false)
    expect(assign).toHaveBeenCalledWith("/")
    expect(known()).toBeNull()
  })

  it("ログアウトの途中（サーバー応答の前）に unauthenticated になっても、セッション切れの知らせも二重の後始末も出さない", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    state.session = { data: sessionOf(A), isPending: false, error: null }
    let finish: () => void = () => {}
    state.signOut.mockImplementation(async () => {
      state.setSession({ data: null, isPending: false, error: null })
      await new Promise<void>((resolve) => (finish = resolve))
      return undefined
    })
    renderProbe()
    await act(async () => screen.getByText("logout-discard").click())
    await settle()
    expect(screen.getByTestId("expired")).toHaveTextContent("none")
    expect(state.cleanupCalls).toEqual([])
    expect(await getUserDb(A).syncQueue.count()).toBe(1)
    await act(async () => finish())
    await waitFor(() => expect(outcomes).toEqual(["logout:ok"]))
    expect(state.cleanupCalls).toEqual([A])
  })

  it("discard なしのログアウトは、キューが failed だけでも止まり、サーバーに何も送らず、DB と lastKnownUser を残す", async () => {
    await getUserDb(A).syncQueue.add(op("q1", "failed"))
    await getUserDb(A).syncQueue.add(op("q2", "inflight"))
    state.session = { data: sessionOf(A), isPending: false, error: null }
    renderProbe()
    await act(async () => screen.getByText("logout").click())
    await waitFor(() => expect(outcomes).toEqual(["logout:unsent-2"]))
    expect(state.signOut).not.toHaveBeenCalled()
    expect(state.cleanupCalls).toEqual([])
    expect(known()?.id).toBe(A)
    // 止まったあとも、セッション切れの判定は動く（loggingOut が立ったままにならない）
    act(() => state.setSession({ data: null, isPending: false, error: null }))
    await waitFor(() => expect(screen.getByTestId("expired")).toHaveTextContent(A))
  })
})

describe("違うユーザーへの切り替えの攻撃", () => {
  it("切り替えの後始末の途中にオフライン（セッション取得の失敗）になっても、新しいユーザーの DB と lastKnownUser は消えない", async () => {
    await getUserDb(A).syncQueue.add(op("qa"))
    await getUserDb(B).syncQueue.add(op("qb"))
    storeKnown(A)
    let release: () => void = () => {}
    state.gate = new Promise<void>((resolve) => (release = resolve))
    state.session = { data: sessionOf(B), isPending: false, error: null }
    renderProbe()
    await waitFor(() => expect(state.cleanupCalls).toEqual([A]))

    act(() => state.setSession({ data: null, isPending: false, error: new TypeError("Failed to fetch") }))
    // 仕様（違うユーザーでのログイン）は「前のユーザーを消してから lastKnownUser を新しいユーザーにする」ので、
    // 後始末の途中は lastKnownUser がまだ A。A は消す記録に入っているので offline では出さない（ゲストの表示）
    expect(screen.getByTestId("status")).not.toHaveTextContent("offline")
    release()
    await waitFor(async () => expect(await exists(A)).toBe(false))
    expect(await exists(B)).toBe(true)
    expect(await getUserDb(B).syncQueue.count()).toBe(1)
    expect(known()?.id).toBe(B)
    expect(localStorage.getItem(PENDING_USER_DB_DELETION_KEY)).toBeNull()
  })

  it("A から B へ切り替えた後始末の途中で A が入り直したら、A の DB と lastKnownUser を消さない", async () => {
    await getUserDb(A).syncQueue.add(op("qa"))
    storeKnown(A)
    let release: () => void = () => {}
    state.gate = new Promise<void>((resolve) => (release = resolve))
    state.session = { data: sessionOf(B), isPending: false, error: null }
    renderProbe()
    await waitFor(() => expect(state.cleanupCalls).toEqual([A]))

    act(() => state.setSession({ data: sessionOf(A), isPending: false, error: null }))
    state.gate = null
    release()
    await settle()
    expect(await exists(A)).toBe(true)
    expect(await getUserDb(A).syncQueue.count()).toBe(1)
    expect(known()?.id).toBe(A)
  })

  it("lastKnownUser が壊れた値でも、違うユーザーの後始末は走らず、新しいユーザーを保存する", async () => {
    localStorage.setItem("lastKnownUser", JSON.stringify({ id: "../../x", name: "x", email: "x", verifiedAt: Date.now() }))
    state.session = { data: sessionOf(B), isPending: false, error: null }
    renderProbe()
    await settle()
    expect(state.cleanupCalls).toEqual([])
    expect(known()?.id).toBe(B)
  })

  it("セッションの ID が形の合わない値（パスのような ID）でも、DB 名に使う後始末はその ID を通さない", async () => {
    storeKnown(A)
    await getUserDb(A).syncQueue.add(op("qa"))
    state.session = { data: sessionOf("../evil"), isPending: false, error: null }
    renderProbe()
    await settle()
    // 保存されない（形の検証）ので、前のユーザー A が "offline" などに残らない
    expect(known()?.id).not.toBe("../evil")
  })
})

describe("セッション切れの攻撃", () => {
  it("未送信の変更があるままセッションが切れたら、変更は残し、端末の鍵だけを消す（#299）", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    await getUserDb(A).keyStore.put({
      id: "key", generation: 1, method: "prf", dataKey: {} as DataKey, lastUsedAt: Date.now(),
    })
    storeKnown(A)
    renderProbe()
    await waitFor(() => expect(screen.getByTestId("expired")).toHaveTextContent(A))
    expect(await getUserDb(A).syncQueue.count()).toBe(1)
    expect(await getUserDb(A).keyStore.get("key")).toBeUndefined()
    expect(state.cleanupCalls).toEqual([])
  })

  it("消すを 2 回押しても例外にならず、知らせは閉じる", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    storeKnown(A)
    renderProbe()
    await waitFor(() => expect(screen.getByTestId("expired")).toHaveTextContent(A))
    await act(async () => {
      screen.getByText("discard-expired").click()
      screen.getByText("discard-expired").click()
    })
    await waitFor(() => expect(outcomes).toHaveLength(2))
    expect(outcomes.every((o) => o === "discard:ok")).toBe(true)
    expect(screen.getByTestId("expired")).toHaveTextContent("none")
    expect(await exists(A)).toBe(false)
  })

  it("セッション切れの判定のあとにオフラインになり、また確かめられても、未送信の変更は消えない", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    storeKnown(A)
    renderProbe()
    await waitFor(() => expect(screen.getByTestId("expired")).toHaveTextContent(A))
    act(() => state.setSession({ data: null, isPending: false, error: new TypeError("offline") }))
    await settle()
    act(() => state.setSession({ data: null, isPending: false, error: { status: 401 } }))
    await settle()
    expect(await getUserDb(A).syncQueue.count()).toBe(1)
    expect(screen.getByTestId("expired")).toHaveTextContent(A)
  })

  it("DB の確かめが IndexedDB のエラーで失敗しても、後始末の列は止まらず、あとの判定が動く", async () => {
    storeKnown(A)
    localStorage.setItem(PENDING_USER_DB_DELETION_KEY, JSON.stringify([B]))
    const spy = vi.spyOn(Dexie, "getDatabaseNames").mockRejectedValue(new Error("idb broken"))
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    renderProbe()
    await settle()
    spy.mockRestore()
    expect(errors).toHaveBeenCalled()
    // 列が止まっていなければ、次の判定で未送信ありを検出できる
    await getUserDb(A).syncQueue.add(op("q1"))
    act(() => state.setSession({ data: null, isPending: false, error: new TypeError("offline") }))
    act(() => state.setSession({ data: null, isPending: false, error: { status: 401 } }))
    await waitFor(() => expect(screen.getByTestId("expired")).toHaveTextContent(A))
    errors.mockRestore()
  })
})
