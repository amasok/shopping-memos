import "fake-indexeddb/auto"
import Dexie from "dexie"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, screen, waitFor } from "@testing-library/react"
import { useSyncExternalStore } from "react"
import { deleteUserDb, getUserDb, userDbName } from "@/lib/db/userDb"
import type { SweepOptions } from "@/lib/auth/deviceCleanup"
import type { LockManagerLike } from "@/lib/db/syncLock"
import { FakeLocks } from "@/test/fakeLocks"

/**
 * 記録にないユーザー DB の片付け（#311）の途中で、ログイン・ログアウトが起きたときを壊しにいくテスト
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
    locks: null as LockManagerLike | null,
    sweeps: [] as (string | null)[],
  }
})

vi.mock("@/infrastructure/auth/client", () => ({
  authClient: {
    useSession: () => ({
      ...useSyncExternalStore(
        (listener) => {
          state.listeners.add(listener)
          return () => state.listeners.delete(listener)
        },
        () => state.session
      ),
      refetch: async () => {},
    }),
    signOut: async () => {
      state.setSession({ data: null, isPending: false, error: null })
    },
    revokeSessions: async () => {},
  },
}))
vi.mock("@/lib/db/guestData", () => ({
  ensureGuestDataMigrated: async () => true,
  clearLoginScopedState: () => {},
}))
const work = await vi.hoisted(async () => (await import("@/test/settle")).trackWork())
vi.mock("@/lib/auth/deviceCleanup", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/deviceCleanup")>()
  return {
    ...actual,
    retryPendingUserDbDeletion: work.track(actual.retryPendingUserDbDeletion),
    sweepUnrecordedUserDbs: work.track((currentUserId: string | null, options: SweepOptions = {}) => {
      state.sweeps.push(currentUserId)
      return actual.sweepUnrecordedUserDbs(currentUserId, { ...options, locks: state.locks, timeoutMs: 1_500 })
    }),
    cleanupUserDevice: work.track(actual.cleanupUserDevice),
    userDbExists: work.track(actual.userDbExists),
    countQueue: work.track(actual.countQueue),
  }
})
const settle = () => act(() => work.idle())

import { AuthProvider, useAuth } from "../AuthContext"

const A = "user-a"
const B = "user-b"
const sessionOf = (id: string) => ({ data: { user: { id, name: id, email: `${id}@example.com` } }, isPending: false, error: null })
const signedOut: Session = { data: null, isPending: false, error: null }

/** 片付けがロックを取る手前で止まる。open() で先へ進む */
function gatedLocks() {
  const inner = new FakeLocks()
  let open = () => {}
  const gate = new Promise<void>((resolve) => {
    open = resolve
  })
  const requested: string[] = []
  const locks: LockManagerLike = {
    request: async (name, options, callback) => {
      requested.push(name)
      await gate
      return inner.request(name, options, callback)
    },
  }
  return { locks, requested, open: () => open() }
}

function Probe() {
  const { status, logout } = useAuth()
  return (
    <div>
      <span data-testid="status">{status}</span>
      <button onClick={() => void logout()}>logout</button>
    </div>
  )
}
const renderProbe = () =>
  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>
  )

const addTag = (id: string) =>
  getUserDb(id).tags.add({ id: "t", name: "野菜", createdAt: new Date(), updatedAt: new Date() })
const exists = async (id: string) => (await Dexie.getDatabaseNames()).includes(userDbName(id))

let assign: ReturnType<typeof vi.fn>
beforeEach(() => {
  localStorage.clear()
  state.session = signedOut
  state.sweeps = []
  state.locks = new FakeLocks()
  vi.stubGlobal("caches", { delete: vi.fn(async () => true) })
  assign = vi.fn()
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...window.location, pathname: "/", search: "", assign },
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await deleteUserDb(A)
  await deleteUserDb(B)
})

describe("片付けの途中のログイン・ログアウト", () => {
  it("片付けの途中でそのユーザーがログインし、記録を保存できなくても、DB は消さない", async () => {
    await addTag(A)
    const gated = gatedLocks()
    state.locks = gated.locks
    renderProbe()
    await waitFor(() => expect(gated.requested).toHaveLength(1))

    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError")
    })
    act(() => state.setSession(sessionOf(A)))
    gated.open()
    await settle()

    expect(await getUserDb(A).tags.count()).toBe(1)
  })

  it("片付けの途中でログアウトしたら、残りの DB は消さない", async () => {
    await addTag(A)
    await addTag(B)
    const gated = gatedLocks()
    state.locks = gated.locks
    state.session = sessionOf(B)
    renderProbe()
    await waitFor(() => expect(gated.requested).toHaveLength(1))

    await act(async () => screen.getByText("logout").click())
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/"))
    gated.open()
    await settle()

    expect(await exists(A)).toBe(true)
  })

  it("片付けは読み込みごとに 1 回だけで、セッションが替わっても繰り返さない", async () => {
    state.session = sessionOf(A)
    renderProbe()
    await settle()
    act(() => state.setSession(sessionOf(A)))
    await settle()
    act(() => state.setSession(signedOut))
    await settle()

    expect(state.sweeps).toEqual([A])
  })
})
