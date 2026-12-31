import "fake-indexeddb/auto"
import Dexie from "dexie"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, screen, waitFor } from "@testing-library/react"
import { useSyncExternalStore } from "react"
import { deleteUserDb, getUserDb, userDbName } from "@/lib/db/userDb"
import type { SyncQueueItem } from "@/lib/db"
import { readResetCopyView, saveResetCopy } from "@/infrastructure/sync/resetCopy"
import type { CleanupOptions, SweepOptions } from "@/lib/auth/deviceCleanup"
import type { LockManagerLike } from "@/lib/db/syncLock"
import { deviceKeyStore } from "@/modules/e2ee/infrastructure/deviceKeyStore"
import { FakeLocks } from "@/test/fakeLocks"
import { newValueKey } from "@/test/valueKey"

/**
 * ログアウトの後始末・違うユーザー・セッション切れ（#62 O9 の D2・D3。tasks 3.2・3.3）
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
    /** 後始末に渡した「だれかがログインしている」（#376） */
    signedInFlags: [] as (boolean | undefined)[],
    locked: [] as string[],
    /** 端末の DB を読めない状態の代わり（null なら本物を使う） */
    countQueue: null as null | ((userId: string) => Promise<number>),
    hasResetCopy: null as null | ((userId: string) => Promise<boolean>),
    /** 後始末で取る同期のロック（null なら使わない） */
    locks: null as LockManagerLike | null,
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
    cleanupUserDevice: work.track(async (userId: string, options: CleanupOptions = {}) => {
      state.cleanupCalls.push(userId)
      state.signedInFlags.push(options.isSignedIn)
      return actual.cleanupUserDevice(userId, { ...options, locks: state.locks, timeoutMs: 200 })
    }),
    retryPendingUserDbDeletion: work.track(actual.retryPendingUserDbDeletion),
    sweepUnrecordedUserDbs: work.track((currentUserId: string | null, options: SweepOptions = {}) =>
      actual.sweepUnrecordedUserDbs(currentUserId, { ...options, locks: state.locks, timeoutMs: 200 })
    ),
    userDbExists: work.track(actual.userDbExists),
    countQueue: work.track((userId: string) => (state.countQueue ?? actual.countQueue)(userId)),
    // ログアウトの前の確かめだけが使う（判定と後始末の列には入らない）。終わらない読みを試すテストがあるので、数えない
    hasResetCopy: (userId: string) => (state.hasResetCopy ?? actual.hasResetCopy)(userId),
    lockUserDevice: work.track(async (userId: string) => {
      state.locked.push(userId)
      return actual.lockUserDevice(userId)
    }),
  }
})
/** 判定と後始末の列が空になるまで（ロックの期限の 200 ミリ秒も、その処理が終わることで待つ） */
const settle = () => act(() => work.idle())

import { AuthProvider, UnsentChangesError, useAuth } from "../AuthContext"
import {
  PENDING_USER_DB_DELETION_KEY,
  PENDING_USER_DB_DELETION_RECHECK_KEY,
  syncLockName,
  UserDbTimeoutError,
} from "@/lib/auth/deviceCleanup"
import { readOfflineUser } from "@/lib/auth/lastKnownUser"

const A = "user-a"
const B = "user-b"

const sessionOf = (id: string, name = id) => ({ user: { id, name, email: `${id}@example.com` } })

function op(id: string, status: SyncQueueItem["status"] = "pending"): SyncQueueItem {
  return { id, seq: 1, entity: "item", entityId: `e-${id}`, type: "create", clientTime: new Date().toISOString(), retryCount: 0, status }
}

function storeKnown(id: string) {
  localStorage.setItem("lastKnownUser", JSON.stringify({ id, name: id, email: `${id}@example.com`, verifiedAt: Date.now() }))
}

const knownId = () => {
  const raw = localStorage.getItem("lastKnownUser")
  return raw ? (JSON.parse(raw) as { id: string }).id : null
}

let assign: ReturnType<typeof vi.fn>
const outcomes: string[] = []
const deletedCaches: string[] = []

function Probe() {
  const { status, expiredUserId, logout, logoutAllDevices, discardExpiredUser } = useAuth()
  const run = (label: string, fn: () => Promise<void>) => () => {
    fn().then(
      () => outcomes.push(`${label}:ok`),
      (error) =>
        outcomes.push(
          `${label}:${error instanceof UnsentChangesError ? `unsent-${error.count}` : error instanceof UserDbTimeoutError ? "timeout" : "error"}`
        )
    )
  }
  return (
    <div>
      <span data-testid="status">{status}</span>
      <span data-testid="expired">{expiredUserId ?? "none"}</span>
      <button onClick={run("logout", () => logout())}>logout</button>
      <button onClick={run("logout", () => logout({ discard: true }))}>logout-discard</button>
      <button onClick={run("all", () => logoutAllDevices())}>logout-all</button>
      <button onClick={run("all", () => logoutAllDevices({ discard: true }))}>logout-all-discard</button>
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

beforeEach(() => {
  localStorage.clear()
  outcomes.length = 0
  deletedCaches.length = 0
  state.cleanupCalls = []
  state.signedInFlags = []
  state.locked = []
  state.countQueue = null
  state.hasResetCopy = null
  state.locks = null
  state.session = { data: null, isPending: false, error: null }
  state.signOut.mockReset().mockImplementation(async () => {
    // signOut の後、セッションの取得はユーザーなしを返す（ログアウトの途中の判定を確かめる）
    state.setSession({ data: null, isPending: false, error: null })
    return undefined
  })
  state.revokeSessions.mockReset().mockImplementation(async () => {
    state.setSession({ data: null, isPending: false, error: null })
    return undefined
  })
  vi.stubGlobal("caches", {
    delete: vi.fn(async (name: string) => {
      deletedCaches.push(name)
      return true
    }),
  })
  assign = vi.fn()
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...window.location, pathname: "/", search: "", assign },
  })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await deleteUserDb(A)
  await deleteUserDb(B)
})

/** サーバーのログアウトも端末の後始末もしていない */
function expectNothingDone() {
  expect(state.signOut).not.toHaveBeenCalled()
  expect(state.revokeSessions).not.toHaveBeenCalled()
  expect(state.cleanupCalls).toEqual([])
  expect(knownId()).toBe(A)
  expect(assign).not.toHaveBeenCalled()
}

describe("ログアウトのときの端末の後始末", () => {
  it("ログアウトするとユーザー DB とランタイムキャッシュと lastKnownUser を消す", async () => {
    await getUserDb(A).tags.add({ id: "t", name: "野菜", createdAt: new Date(), updatedAt: new Date() })
    state.session = { data: sessionOf(A), isPending: false, error: null }
    renderProbe()
    expect(knownId()).toBe(A)

    await act(async () => screen.getByText("logout").click())
    await waitFor(() => expect(outcomes).toEqual(["logout:ok"]))

    expect(await exists(A)).toBe(false)
    expect(deletedCaches.sort()).toEqual(["sm-v3-images", "sm-v3-pages", "sm-v3-rsc"])
    expect(knownId()).toBeNull()
    expect(assign).toHaveBeenCalledWith("/")
  })

  it("ログアウトの途中はセッション切れの判定をしない（DB は一度だけ消し、知らせを出さない）", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    state.session = { data: sessionOf(A), isPending: false, error: null }
    renderProbe()

    await act(async () => screen.getByText("logout-discard").click())
    await waitFor(() => expect(outcomes).toEqual(["logout:ok"]))

    expect(screen.getByTestId("status")).toHaveTextContent("unauthenticated")
    expect(state.cleanupCalls).toEqual([A])
    expect(screen.getByTestId("expired")).toHaveTextContent("none")
    expect(await exists(A)).toBe(false)
  })

  it("すべての端末からログアウトしても端末の後始末をする", async () => {
    await getUserDb(A).tags.add({ id: "t", name: "野菜", createdAt: new Date(), updatedAt: new Date() })
    state.session = { data: sessionOf(A), isPending: false, error: null }
    renderProbe()

    await act(async () => screen.getByText("logout-all").click())
    await waitFor(() => expect(outcomes).toEqual(["all:ok"]))

    expect(await exists(A)).toBe(false)
    expect(deletedCaches).toHaveLength(3)
    expect(knownId()).toBeNull()
  })

  it("サーバーのログアウトに失敗したら端末の後始末をしない（すべての端末）", async () => {
    await getUserDb(A).tags.add({ id: "t", name: "野菜", createdAt: new Date(), updatedAt: new Date() })
    state.revokeSessions.mockImplementation(async () => ({ error: { status: 500 } }))
    state.session = { data: sessionOf(A), isPending: false, error: null }
    renderProbe()

    await act(async () => screen.getByText("logout-all").click())
    await waitFor(() => expect(outcomes).toEqual(["all:error"]))

    expect(await exists(A)).toBe(true)
    expect(knownId()).toBe(A)
    expect(state.cleanupCalls).toEqual([])
    expect(assign).not.toHaveBeenCalled()
  })

  it("ログアウトの API が失敗したら端末の後始末をしない", async () => {
    await getUserDb(A).tags.add({ id: "t", name: "野菜", createdAt: new Date(), updatedAt: new Date() })
    state.signOut.mockRejectedValue(new TypeError("Failed to fetch"))
    state.session = { data: sessionOf(A), isPending: false, error: null }
    renderProbe()

    await act(async () => screen.getByText("logout").click())
    await waitFor(() => expect(outcomes).toEqual(["logout:error"]))

    expect(await exists(A)).toBe(true)
    expect(knownId()).toBe(A)
    expect(assign).not.toHaveBeenCalled()
  })

  it.each([
    ["logout", "logout"],
    ["logout-all", "all"],
  ])("破棄の指定なしの %s は変更があれば後始末をしない（サーバーのログアウトもしない）", async (button, label) => {
    await getUserDb(A).syncQueue.add(op("q1", "failed"))
    state.session = { data: sessionOf(A), isPending: false, error: null }
    renderProbe()

    await act(async () => screen.getByText(button).click())
    await waitFor(() => expect(outcomes).toEqual([`${label}:unsent-1`]))

    expect(state.signOut).not.toHaveBeenCalled()
    expect(state.revokeSessions).not.toHaveBeenCalled()
    expect(await getUserDb(A).syncQueue.count()).toBe(1)
    expect(knownId()).toBe(A)
  })

  it.each([
    ["logout", "logout"],
    ["logout-all", "all"],
  ])("%s は件数を期限までに数えられなければ、サーバーのログアウトも後始末もしない", async (button, label) => {
    state.session = { data: sessionOf(A), isPending: false, error: null }
    state.countQueue = async () => {
      throw new UserDbTimeoutError()
    }
    renderProbe()

    await act(async () => screen.getByText(button).click())
    await waitFor(() => expect(outcomes).toEqual([`${label}:timeout`]))
    expectNothingDone()
  })

  it("作り直しの写しがあるかを 5 秒で確かめられなければ、サーバーのログアウトも後始末もしない", async () => {
    state.session = { data: sessionOf(A), isPending: false, error: null }
    state.hasResetCopy = () => new Promise(() => {})
    renderProbe()

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      await act(async () => screen.getByText("logout-discard").click())
      await act(() => vi.advanceTimersByTimeAsync(4_999))
      expect(outcomes).toEqual([])
      await act(() => vi.advanceTimersByTimeAsync(1))
      expect(outcomes).toEqual(["logout:timeout"])
    } finally {
      vi.useRealTimers()
    }
    expectNothingDone()
  })

  it("破棄の指定があれば、変更があってもログアウトしてユーザー DB を消す", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    state.session = { data: sessionOf(A), isPending: false, error: null }
    renderProbe()

    await act(async () => screen.getByText("logout-all-discard").click())
    await waitFor(() => expect(outcomes).toEqual(["all:ok"]))

    expect(state.revokeSessions).toHaveBeenCalledTimes(1)
    expect(await exists(A)).toBe(false)
  })
})

describe("違うユーザーでのログイン", () => {
  it("違うユーザーでログインすると前のユーザーの DB を消す", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    storeKnown(A)
    state.session = { data: sessionOf(B), isPending: false, error: null }
    renderProbe()

    // 前のユーザーの後始末を終えてから、新しいユーザーを保存する（それまでは前のユーザーを消す記録に入れる）
    expect(knownId()).toBe(A)
    expect(JSON.parse(localStorage.getItem(PENDING_USER_DB_DELETION_KEY)!)).toEqual([A])
    await waitFor(() => expect(knownId()).toBe(B))
    expect(await exists(A)).toBe(false)
    expect(deletedCaches).toHaveLength(3)
    expect(localStorage.getItem(PENDING_USER_DB_DELETION_KEY)).toBeNull()
    // 前の人のプッシュの登録を、今の人のセッションで消せる（#376）
    expect(state.signedInFlags).toEqual([true])
  })

  it("作り直しの待ちの写しがあるユーザーの DB は、違うユーザーでログインしても消さず、戻れば続けられる", async () => {
    await getUserDb(A).tags.add({ id: "t1", name: "食品", createdAt: new Date(), updatedAt: new Date() } as never)
    await saveResetCopy(getUserDb(A), A, await newValueKey(1))
    storeKnown(A)
    state.session = { data: sessionOf(B), isPending: false, error: null }
    const { unmount } = renderProbe()
    await waitFor(() => expect(knownId()).toBe(B))
    expect(await readResetCopyView(A)).toMatchObject({ rowCount: 1 })
    unmount()

    state.session = { data: sessionOf(A), isPending: false, error: null }
    renderProbe()
    await waitFor(() => expect(knownId()).toBe(A))
    expect(await readResetCopyView(A)).toMatchObject({ rowCount: 1 })
    expect(await getUserDb(A).tags.count()).toBe(1)
  })

  it("切り替えの後始末の途中は、前のユーザーを offline で出さない", async () => {
      await getUserDb(A).syncQueue.add(op("q1"))
    storeKnown(A)
    state.session = { data: sessionOf(B), isPending: false, error: null }
    renderProbe()
    act(() => state.setSession({ data: null, isPending: false, error: new TypeError("Failed to fetch") }))
    expect(screen.getByTestId("status")).not.toHaveTextContent("offline")
    // 後始末を、次のテストに持ち越さない
    await waitFor(() => expect(localStorage.getItem(PENDING_USER_DB_DELETION_KEY)).toBeNull())
    vi.unstubAllEnvs()
  })

  it("同じユーザーなら DB を消さない", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    storeKnown(A)
    state.session = { data: sessionOf(A, "新しい名前"), isPending: false, error: null }
    renderProbe()

    await settle()
    expect(state.cleanupCalls).toEqual([])
    expect(await getUserDb(A).syncQueue.count()).toBe(1)
    expect(JSON.parse(localStorage.getItem("lastKnownUser")!).name).toBe("新しい名前")
  })

  it("消せなかったユーザー DB を次の起動で消し直す", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    localStorage.setItem(PENDING_USER_DB_DELETION_KEY, JSON.stringify([A]))
    state.session = { data: null, isPending: true, error: null }
    renderProbe()

    await waitFor(async () => expect(await exists(A)).toBe(false))
    expect(localStorage.getItem(PENDING_USER_DB_DELETION_KEY)).toBeNull()
  })

  it("再ログインしたユーザーの DB は消し直さない（記録から外す）", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    storeKnown(A)
    localStorage.setItem(PENDING_USER_DB_DELETION_KEY, JSON.stringify([A]))
    state.session = { data: sessionOf(A), isPending: false, error: null }
    renderProbe()

    await settle()
    expect(localStorage.getItem(PENDING_USER_DB_DELETION_KEY)).toBeNull()
    expect(await getUserDb(A).syncQueue.count()).toBe(1)
  })
})

describe("記録から外れたユーザーの DB（#311）", () => {
  const tag = { id: "t", name: "野菜", createdAt: new Date(), updatedAt: new Date() }

  beforeEach(() => {
    state.locks = new FakeLocks()
  })

  it.each([
    ["違うユーザーがログインしたら", { data: sessionOf(B), isPending: false, error: null }, B],
    ["セッションがないと確かめたら", { data: null, isPending: false, error: null }, null],
  ])("lastKnownUser が壊れていても、%s前のユーザーの DB を消す", async (_label, session, known) => {
    await getUserDb(A).tags.add(tag)
    localStorage.setItem("lastKnownUser", "{broken")
    state.session = session
    renderProbe()
    await settle()
    expect(await exists(A)).toBe(false)
    expect(knownId()).toBe(known)
  })

  it("lastKnownUser が壊れていても、同じユーザーのログインなら DB を残す", async () => {
    await getUserDb(A).tags.add(tag)
    localStorage.setItem("lastKnownUser", "{broken")
    state.session = { data: sessionOf(A), isPending: false, error: null }
    renderProbe()
    await settle()
    expect(await getUserDb(A).tags.count()).toBe(1)
  })

  it.each([
    ["取得中", { data: null, isPending: true, error: null }],
    ["通信のエラー", { data: null, isPending: false, error: new TypeError("Failed to fetch") }],
  ])("セッションがわからない間（%s）は消さない", async (_label, session) => {
    await getUserDb(A).tags.add(tag)
    state.session = session
    renderProbe()
    await settle()
    expect(await getUserDb(A).tags.count()).toBe(1)
  })

  it("ストレージに書けなくて今のユーザーを記録できなければ、ほかの DB も消さない", async () => {
    await getUserDb(A).tags.add(tag)
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError")
    })
    state.session = { data: sessionOf(B), isPending: false, error: null }
    renderProbe()
    await settle()
    setItem.mockRestore()
    expect(await getUserDb(A).tags.count()).toBe(1)
  })
})

describe("違うユーザーへの切り替えの途中の、新しいユーザーのログアウト（#311）", () => {
  /** A の後始末がロックを待つ間に、B がログアウトする */
  async function logoutDuringSwitch() {
    const locks = new FakeLocks()
    const release = locks.hold(syncLockName(A))
    state.locks = locks
    storeKnown(A)
    state.session = { data: sessionOf(B), isPending: false, error: null }
    const { unmount } = renderProbe()
    await waitFor(() => expect(locks.requests.length).toBeGreaterThan(0))
    await act(async () => screen.getByText("logout").click())
    release()
    await waitFor(() => expect(outcomes).toEqual(["logout:ok"]))
    await settle()
    unmount()
  }

  it("前のユーザーの DB は、ホームを読み込み直したときに消える", async () => {
    await getUserDb(A).tags.add({ id: "t", name: "野菜", createdAt: new Date(), updatedAt: new Date() })
    await logoutDuringSwitch()
    renderProbe()
    await settle()
    expect(await exists(A)).toBe(false)
    expect(knownId()).toBeNull()
    expect(localStorage.getItem(PENDING_USER_DB_DELETION_KEY)).toBeNull()
  })

  it("前のユーザーに未送信の変更があれば残し、セッション切れとして知らせる", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    await logoutDuringSwitch()
    renderProbe()
    await waitFor(() => expect(screen.getByTestId("expired")).toHaveTextContent(A))
    expect(await getUserDb(A).syncQueue.count()).toBe(1)
  })
})

describe("後始末で同期のロックを取れないとき（#354）", () => {
  let locks: FakeLocks
  let release: () => void

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    locks = new FakeLocks()
    release = locks.hold(syncLockName(A))
    state.locks = locks
  })
  afterEach(() => {
    vi.mocked(console.error).mockRestore()
  })

  const readIds = (key: string) => JSON.parse(localStorage.getItem(key) ?? "[]") as string[]
  const storeKey = async (id: string) =>
    deviceKeyStore.write(id, { generation: 1, method: "prf", dataKey: (await newValueKey(1)).key, lastUsedAt: Date.now() })
  const addTag = (id: string) =>
    getUserDb(id).tags.add({ id: "t", name: "野菜", createdAt: new Date(), updatedAt: new Date() })
  const relogin = (id: string) => act(() => state.setSession({ data: sessionOf(id), isPending: false, error: null }))
  /** 後始末がロックを待つところまで進むのを待つ */
  const waitForLock = () => waitFor(() => expect(locks.requests.length).toBeGreaterThan(0))

  it.each([
    ["logout", 0, [A]],
    ["logout-discard", 1, []],
  ])("%s はロックを取れなくても終わり、DB と記録を残す（数え直す印は、破棄を選んでいないときだけ）", async (button, queued, recheck) => {
    await addTag(A)
    if (queued) await getUserDb(A).syncQueue.add(op("q1"))
    state.session = { data: sessionOf(A), isPending: false, error: null }
    renderProbe()

    await act(async () => screen.getByText(button).click())
    await waitFor(() => expect(outcomes).toEqual(["logout:ok"]))

    expect(assign).toHaveBeenCalledWith("/")
    expect(knownId()).toBeNull()
    expect(await getUserDb(A).tags.count()).toBe(1)
    expect(await getUserDb(A).syncQueue.count()).toBe(queued)
    expect(readIds(PENDING_USER_DB_DELETION_KEY)).toEqual([A])
    expect(readIds(PENDING_USER_DB_DELETION_RECHECK_KEY)).toEqual(recheck)
  })

  it.each([
    ["ロックを取れても", true],
    ["期限を過ぎても", false],
  ])("セッション切れの後始末を待つ間に入り直した人の鍵と DB は消さない（%s）", async (_label, isReleased) => {
    await addTag(A)
    await storeKey(A)
    storeKnown(A)
    renderProbe()
    await waitForLock()

    relogin(A)
    if (isReleased) release()
    await settle()

    expect(await getUserDb(A).tags.count()).toBe(1)
    expect(await deviceKeyStore.read(A)).not.toBeNull()
    expect(knownId()).toBe(A)
    expect(readOfflineUser()?.id).toBe(A)
    expect(readIds(PENDING_USER_DB_DELETION_KEY)).toEqual([])
  })

  it("待つ間に入り直したユーザーの DB は記録に入れない", async () => {
    await addTag(A)
    await storeKey(A)
    storeKnown(A)
    state.session = { data: sessionOf(B), isPending: false, error: null }
    renderProbe()
    await waitForLock()

    relogin(A)
    await settle()

    expect(await getUserDb(A).tags.count()).toBe(1)
    expect(await deviceKeyStore.read(A)).not.toBeNull()
    expect(knownId()).toBe(A)
    expect(readIds(PENDING_USER_DB_DELETION_KEY)).toEqual([])
  })

  it.each([
    ["ロックを取れても", true],
    ["期限を過ぎても", false],
  ])("ほかのタブで入り直した人の鍵と DB も消さない（セッション切れ。%s）", async (_label, isReleased) => {
    await addTag(A)
    await storeKey(A)
    storeKnown(A)
    renderProbe()
    await waitForLock()

    // このタブのセッションには伝わらない
    storeKnown(A)
    await getUserDb(A).syncQueue.add(op("q1"))
    if (isReleased) release()
    await settle()

    expect(await getUserDb(A).syncQueue.count()).toBe(1)
    expect(await deviceKeyStore.read(A)).not.toBeNull()
    expect(readOfflineUser()?.id).toBe(A)
  })

  it.each([
    ["logout-discard", { user: { id: A } }],
    ["違うユーザーへの切り替え", { user: { id: B } }],
  ])("ほかのタブで入り直した人の DB も消さない（%s）", async (button, session) => {
    await addTag(A)
    await storeKey(A)
    storeKnown(A)
    state.session = { data: session, isPending: false, error: null }
    renderProbe()
    if (session.user.id === A) await act(async () => screen.getByText(button).click())
    await waitForLock()

    localStorage.setItem(
      "lastKnownUser",
      JSON.stringify({ id: A, name: "A", email: "a@example.com", verifiedAt: Date.now() + 1000 })
    )
    localStorage.removeItem(PENDING_USER_DB_DELETION_KEY)
    release()
    await settle()

    expect(await getUserDb(A).tags.count()).toBe(1)
    expect(await deviceKeyStore.read(A)).not.toBeNull()
    expect(knownId()).toBe(A)
    expect(readIds(PENDING_USER_DB_DELETION_KEY)).toEqual([])
  })

  it("セッション切れの後始末を待つ間にほかのタブが積んだ変更は、ロックを取れても消さない", async () => {
    await addTag(A)
    await storeKey(A)
    storeKnown(A)
    renderProbe()
    await waitForLock()
    await getUserDb(A).syncQueue.add(op("q1"))
    release()
    await settle()

    expect(await getUserDb(A).syncQueue.count()).toBe(1)
    expect(knownId()).toBe(A)
    expect(readOfflineUser()).toBeNull()
    expect(await deviceKeyStore.read(A)).toBeNull()
    expect(readIds(PENDING_USER_DB_DELETION_KEY)).toEqual([])
  })

  it("破棄を選ばないログアウトの後始末を待つ間にほかのタブが積んだ変更は、ロックを取れても消さない", async () => {
    await addTag(A)
    state.session = { data: sessionOf(A), isPending: false, error: null }
    renderProbe()
    await act(async () => screen.getByText("logout").click())
    await waitForLock()
    await getUserDb(A).syncQueue.add(op("q1"))
    release()
    await waitFor(() => expect(outcomes).toEqual(["logout:ok"]))

    expect(await getUserDb(A).syncQueue.count()).toBe(1)
    expect(knownId()).toBeNull()
    expect(readIds(PENDING_USER_DB_DELETION_KEY)).toEqual([A])
    expect(readIds(PENDING_USER_DB_DELETION_RECHECK_KEY)).toEqual([A])
  })

  it("後始末を待つ間に取り直しが始まって通信が切れても、セッション切れの人をログイン中として出さない", async () => {
    await addTag(A)
    storeKnown(A)
    renderProbe()
    await waitForLock()
    act(() => state.setSession({ data: null, isPending: true, error: null }))
    act(() => state.setSession({ data: null, isPending: false, error: new TypeError("Failed to fetch") }))
    await settle()
    expect(screen.getByTestId("status")).toHaveTextContent("unauthenticated")
  })

  it("「消す」の後始末を待つ間にほかのタブで入り直した人の DB も消さない", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    storeKnown(A)
    renderProbe()
    await waitFor(() => expect(screen.getByTestId("expired")).toHaveTextContent(A))
    act(() => screen.getByText("discard-expired").click())
    await waitForLock()
    storeKnown(A)
    release()
    await settle()
    expect(await getUserDb(A).syncQueue.count()).toBe(1)
    expect(readOfflineUser()?.id).toBe(A)
  })

  it("「消す」の後始末を待つ間に入り直した人の DB も消さない", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    storeKnown(A)
    renderProbe()
    await waitFor(() => expect(screen.getByTestId("expired")).toHaveTextContent(A))
    act(() => screen.getByText("discard-expired").click())
    await waitForLock()

    relogin(A)
    await settle()

    expect(await getUserDb(A).syncQueue.count()).toBe(1)
    expect(knownId()).toBe(A)
    expect(readIds(PENDING_USER_DB_DELETION_KEY)).toEqual([])
  })

  it("セッション切れの後始末でロックを取れなければ次の起動で数え直す", async () => {
    await addTag(A)
    storeKnown(A)
    const { unmount } = renderProbe()
    await waitForLock()
    await settle()
    expect(knownId()).toBe(A)
    expect(readOfflineUser()).toBeNull()
    expect(readIds(PENDING_USER_DB_DELETION_KEY)).toEqual([])
    unmount()

    // その後にほかのタブが積み、次に起動する
    await getUserDb(A).syncQueue.add(op("q1"))
    release()
    renderProbe()
    await waitFor(() => expect(screen.getByTestId("expired")).toHaveTextContent(A))
    expect(await getUserDb(A).syncQueue.count()).toBe(1)
  })

  it("消す記録に残ったユーザーが、別のユーザーの記録のある端末で入り直しても、起動の消し直しで消さない", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    storeKnown(B)
    localStorage.setItem(PENDING_USER_DB_DELETION_KEY, JSON.stringify([A]))
    state.session = { data: sessionOf(A), isPending: false, error: null }
    renderProbe()

    await waitFor(() => expect(knownId()).toBe(A))
    expect(await getUserDb(A).syncQueue.count()).toBe(1)
    expect(readIds(PENDING_USER_DB_DELETION_KEY)).toEqual([])
  })
})

describe("セッション切れ（セッションがないと確かめたとき）", () => {
  it("セッションがなく未送信の変更もなければ後始末をする", async () => {
    await getUserDb(A).tags.add({ id: "t", name: "野菜", createdAt: new Date(), updatedAt: new Date() })
    storeKnown(A)
    renderProbe()

    await waitFor(async () => expect(await exists(A)).toBe(false))
    expect(knownId()).toBeNull()
    expect(deletedCaches).toHaveLength(3)
    expect(screen.getByTestId("expired")).toHaveTextContent("none")
  })

  it("セッションがなく未送信の変更があれば残して知らせる", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    storeKnown(A)
    renderProbe()

    await waitFor(() => expect(screen.getByTestId("expired")).toHaveTextContent(A))
    expect(await getUserDb(A).syncQueue.count()).toBe(1)
    expect(knownId()).toBe(A)
    expect(state.cleanupCalls).toEqual([])
  })

  it("セッション切れで変更を残したユーザーは、そのあと通信のエラーになっても offline で出さない", async () => {
      await getUserDb(A).syncQueue.add(op("q1"))
    storeKnown(A)
    renderProbe()
    await waitFor(() => expect(screen.getByTestId("expired")).toHaveTextContent(A))

    // 拾った人が機内モードにして開き直す
    act(() => state.setSession({ data: null, isPending: false, error: new TypeError("Failed to fetch") }))
    expect(screen.getByTestId("status")).toHaveTextContent("unauthenticated")
    // 変更の持ち主の記録は残す
    expect(knownId()).toBe(A)
    expect(await getUserDb(A).syncQueue.count()).toBe(1)

    // 同じユーザーでログインし直すと、また offline に使える
    act(() => state.setSession({ data: sessionOf(A), isPending: false, error: null }))
    expect(JSON.parse(localStorage.getItem("lastKnownUser")!).verifiedAt).toBeGreaterThan(0)
    vi.unstubAllEnvs()
  })

  it("セッション切れで件数を数えられなければ何も消さない", async () => {
    await getUserDb(A).tags.add({ id: "t", name: "野菜", createdAt: new Date(), updatedAt: new Date() })
    storeKnown(A)
    state.countQueue = async () => {
      throw new UserDbTimeoutError()
    }
    renderProbe()

    await waitFor(() => expect(readOfflineUser()).toBeNull())
    await waitFor(() => expect(screen.getByTestId("expired")).toHaveTextContent(A))
    expect(state.cleanupCalls).toEqual([])
    expect(knownId()).toBe(A)
    expect(await getUserDb(A).tags.count()).toBe(1)
    // 鍵は残さない
    expect(state.locked).toEqual([A])

    // その後にオフラインになっても、ログイン中として出ない
    act(() => state.setSession({ data: null, isPending: false, error: new TypeError("Failed to fetch") }))
    expect(screen.getByTestId("status")).toHaveTextContent("unauthenticated")
  })

  it("401 でも同じに扱う", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    storeKnown(A)
    state.session = { data: null, isPending: false, error: { status: 401 } }
    renderProbe()
    await waitFor(() => expect(screen.getByTestId("expired")).toHaveTextContent(A))
  })

  // Scenario: 退会の後に開いた端末のデータが消える（#360。退会した人のセッションはなくなり、401 か空の答えになる）
  it("退会した人の端末は、送っていない変更がなければ開くと消え、あれば「消す」を押すと消えて、どちらもゲストに戻る", async () => {
    const tag = { id: "t", name: "野菜", createdAt: new Date(), updatedAt: new Date() }
    await getUserDb(A).tags.add(tag)
    state.session = { data: sessionOf(A), isPending: false, error: null }
    const view = renderProbe()
    expect(screen.getByTestId("status")).toHaveTextContent("authenticated")
    act(() => state.setSession({ data: null, isPending: false, error: { status: 401 } }))
    await waitFor(async () => expect(await exists(A)).toBe(false))
    expect(screen.getByTestId("status")).toHaveTextContent("unauthenticated")
    expect(knownId()).toBeNull()
    view.unmount()

    await getUserDb(B).tags.add(tag)
    await getUserDb(B).syncQueue.add(op("q1"))
    storeKnown(B)
    renderProbe()
    await waitFor(() => expect(screen.getByTestId("expired")).toHaveTextContent(B))
    expect(screen.getByTestId("status")).toHaveTextContent("unauthenticated")
    await act(async () => screen.getByText("discard-expired").click())
    await waitFor(() => expect(outcomes).toEqual(["discard:ok"]))
    expect(await exists(B)).toBe(false)
    expect(knownId()).toBeNull()
  })

  it("ユーザー DB がなければ lastKnownUser だけを消す", async () => {
    storeKnown(A)
    renderProbe()
    await waitFor(() => expect(knownId()).toBeNull())
    expect(await exists(A)).toBe(false)
    expect(state.cleanupCalls).toEqual([])
  })

  it("通信のエラー（セッションがわからない）では何もしない", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    storeKnown(A)
    state.session = { data: null, isPending: false, error: new TypeError("Failed to fetch") }
    renderProbe()
    await settle()
    expect(screen.getByTestId("expired")).toHaveTextContent("none")
    expect(knownId()).toBe(A)
    expect(state.locked).toEqual([])
    expect(state.cleanupCalls).toEqual([])
  })

  it("消すを押して確かめると前の人のデータを消して知らせを閉じる", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    storeKnown(A)
    renderProbe()
    await waitFor(() => expect(screen.getByTestId("expired")).toHaveTextContent(A))

    await act(async () => screen.getByText("discard-expired").click())
    await waitFor(() => expect(outcomes).toEqual(["discard:ok"]))

    expect(screen.getByTestId("expired")).toHaveTextContent("none")
    expect(await exists(A)).toBe(false)
    expect(knownId()).toBeNull()
    expect(deletedCaches).toHaveLength(3)
  })

  it("作り直しの写しがあっても、消すを押すと未送信の変更は消え、入り直しても送られない。写しは残る（#345）", async () => {
    await getUserDb(A).tags.add({ id: "t1", name: "食品", createdAt: new Date(), updatedAt: new Date() } as never)
    await saveResetCopy(getUserDb(A), A, await newValueKey(1))
    await getUserDb(A).syncQueue.add(op("q1"))
    storeKnown(A)
    const { unmount } = renderProbe()
    await waitFor(() => expect(screen.getByTestId("expired")).toHaveTextContent(A))

    await act(async () => screen.getByText("discard-expired").click())
    await waitFor(() => expect(outcomes).toEqual(["discard:ok"]))
    expect(screen.getByTestId("expired")).toHaveTextContent("none")
    expect(knownId()).toBeNull()
    unmount()

    state.session = { data: sessionOf(A), isPending: false, error: null }
    renderProbe()
    await waitFor(() => expect(knownId()).toBe(A))
    await settle()
    expect(await getUserDb(A).syncQueue.count()).toBe(0)
    expect(await readResetCopyView(A)).toMatchObject({ rowCount: 1 })
  })

  it("同じユーザーで再ログインすると知らせが消え、残っていた変更を残す（同期が送る）", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    storeKnown(A)
    renderProbe()
    await waitFor(() => expect(screen.getByTestId("expired")).toHaveTextContent(A))

    act(() => state.setSession({ data: sessionOf(A), isPending: false, error: null }))

    expect(screen.getByTestId("status")).toHaveTextContent("authenticated")
    expect(screen.getByTestId("expired")).toHaveTextContent("none")
    await settle()
    expect(await getUserDb(A).syncQueue.count()).toBe(1)
    expect(state.cleanupCalls).toEqual([])
  })
})
