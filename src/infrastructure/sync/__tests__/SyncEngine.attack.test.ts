// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ShoppingMemosDB, type SyncQueueItem } from "@/lib/db"
import { getMeta, setMeta } from "@/lib/db/meta"
import type { SyncPullInput, SyncPullOutput, SyncPushInput, SyncPushOutput, SyncPushResult } from "@/shared/schemas/sync"
import { SyncEngine, type SyncEngineOptions } from "../SyncEngine"

const SERVER_TIME = "2026-11-17T10:00:00.000Z"
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`

let database: ShoppingMemosDB
let engines: SyncEngine[]

function op(n: number, overrides: Partial<SyncQueueItem> = {}): SyncQueueItem {
  return {
    id: uuid(n),
    seq: n,
    entity: "item",
    entityId: uuid(1000 + n),
    type: "update",
    patch: { name: `t${n}` },
    clientTime: SERVER_TIME,
    retryCount: 0,
    status: "pending",
    ...overrides,
  }
}

function pullPage(overrides: Partial<SyncPullOutput> = {}): SyncPullOutput {
  return {
    serverTime: SERVER_TIME,
    changes: { tags: [], items: [], lists: [], listItems: [] },
    memberships: { groupIds: [] },
    nextCursor: "c1",
    hasMore: false,
    ...overrides,
  }
}

const applyAll = async (input: SyncPushInput): Promise<SyncPushOutput> => ({
  serverTime: SERVER_TIME,
  results: input.operations.map((o) => ({ opId: o.opId, status: "applied" as const })),
})

const conflict = (opId: string, withRow = true): SyncPushResult => ({
  opId,
  status: "conflict",
  reason: "stale",
  ...(withRow ? { serverRow: { id: uuid(1000 + Number(opId.slice(-12))), name: "server", createdAt: SERVER_TIME, updatedAt: SERVER_TIME } } : {}),
})

function engine(overrides: Partial<SyncEngineOptions> = {}) {
  const transport = {
    push: vi.fn(applyAll),
    pull: vi.fn<(input: SyncPullInput) => Promise<SyncPullOutput>>(async () => pullPage()),
  }
  const instance = new SyncEngine({
    db: database,
    transport,
    mode: "full",
    lockName: "sync-attack",
    locks: null,
    setTimer: () => 0,
    clearTimer: () => {},
    ...overrides,
  })
  engines.push(instance)
  return { instance, transport: (overrides.transport as typeof transport | undefined) ?? transport }
}

const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

beforeEach(() => {
  database = new ShoppingMemosDB(`engine-attack-${crypto.randomUUID()}`)
  engines = []
})
afterEach(async () => {
  await Promise.all(engines.map((e) => e.stop()))
  vi.restoreAllMocks()
  await database.delete()
})

describe("競合の知らせの攻撃", () => {
  it("rerun をまたぐ 1 回の sync() 呼び出し（sync 中に sync を呼ぶ）でも、合計の件数で 1 回だけ知らせる", async () => {
    await database.syncQueue.bulkAdd([op(1), op(2)])
    const onConflictBatch = vi.fn()
    const gate = deferred<void>()
    let calls = 0
    const push = vi.fn(async (input: SyncPushInput) => {
      calls += 1
      if (calls === 1) await gate.promise
      return { serverTime: SERVER_TIME, results: input.operations.map((o) => conflict(o.opId)) }
    })
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) }, onConflictBatch })
    const first = instance.sync()
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1))
    // 実行中に積んで、もう一度 sync を呼ぶ（rerun になる）
    await database.syncQueue.add(op(3))
    const second = instance.sync()
    gate.resolve()
    await Promise.all([first, second])
    expect(push.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(onConflictBatch).toHaveBeenCalledTimes(1)
    expect(onConflictBatch).toHaveBeenCalledWith(3)
  })

  it("push が途中で失敗しても（500）、それまでに置き換えた競合は知らせる", async () => {
    await database.syncQueue.bulkAdd(Array.from({ length: 101 }, (_, i) => op(i + 1)))
    const onConflictBatch = vi.fn()
    let calls = 0
    const push = vi.fn(async (input: SyncPushInput) => {
      calls += 1
      if (calls === 2) throw Object.assign(new Error("boom"), { data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 } })
      return { serverTime: SERVER_TIME, results: input.operations.map((o) => conflict(o.opId)) }
    })
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) }, onConflictBatch })
    await instance.sync()
    expect(onConflictBatch).toHaveBeenCalledExactlyOnceWith(100)
  })

  it("競合がなければ、何回同期しても呼ばない", async () => {
    await database.syncQueue.bulkAdd([op(1)])
    const onConflictBatch = vi.fn()
    const { instance } = engine({ onConflictBatch })
    await instance.sync()
    await instance.sync()
    expect(onConflictBatch).not.toHaveBeenCalled()
  })

  it("サーバーの行のある競合とない競合が混ざったら、置き換えた分だけ数える", async () => {
    await database.syncQueue.bulkAdd([op(1), op(2), op(3)])
    const onConflictBatch = vi.fn()
    const push = vi.fn(async (input: SyncPushInput) => ({
      serverTime: SERVER_TIME,
      results: input.operations.map((o, i) => conflict(o.opId, i !== 1)),
    }))
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) }, onConflictBatch })
    await instance.sync()
    expect(onConflictBatch).toHaveBeenCalledExactlyOnceWith(2)
  })

  it("onConflictBatch が例外を投げても sync() は isSyncing を戻して終わる", async () => {
    await database.syncQueue.bulkAdd([op(1)])
    const onConflictBatch = vi.fn(() => {
      throw new Error("toast failed")
    })
    const push = vi.fn(async (input: SyncPushInput) => ({ serverTime: SERVER_TIME, results: input.operations.map((o) => conflict(o.opId)) }))
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) }, onConflictBatch })
    await instance.sync().catch(() => {})
    expect(instance.getState().isSyncing).toBe(false)
    // 次の同期が詰まらない
    await database.syncQueue.add(op(2))
    await instance.sync().catch(() => {})
    expect(instance.getState().isSyncing).toBe(false)
  })
})

describe("破棄の途中の同期（D8）", () => {
  it("pull の最中に破棄しても、そのあとの pull はカーソルなしで取り、サーバーの値に戻る", async () => {
    await database.items.add({ id: uuid(1001), name: "端末の名前", quantity: 1, tagIds: [], createdAt: new Date(0), updatedAt: new Date(0) })
    await database.syncQueue.add(op(1, { entityId: uuid(1001), patch: { name: "端末の名前" }, status: "failed", lastError: "forbidden" }))
    await setMeta(database, "cursor", "c0")
    const gate = deferred<void>()
    let first = true
    const pull = vi.fn(async (input: SyncPullInput) => {
      if (first) {
        first = false
        await gate.promise
        return pullPage({ nextCursor: "c-stale" })
      }
      return input.cursor === undefined
        ? pullPage({
            changes: {
              tags: [],
              items: [{ id: uuid(1001), name: "サーバーの名前", quantity: 1, tagIds: [], createdAt: SERVER_TIME, updatedAt: SERVER_TIME, deletedAt: null }],
              lists: [],
              listItems: [],
            },
          })
        : pullPage()
    })
    const { instance } = engine({ transport: { push: vi.fn(applyAll), pull } })
    const running = instance.sync()
    await vi.waitFor(() => expect(pull).toHaveBeenCalledTimes(1))
    await instance.discardFailed(uuid(1))
    gate.resolve()
    await running
    await instance.sync()
    // 破棄のあとに取った pull の少なくとも 1 回は、カーソルなしでなければ、サーバーの値に戻らない
    expect((await database.items.get(uuid(1001)))?.name).toBe("サーバーの名前")
  })

  it("push の最中（inflight）に、同じ対象の failed を破棄しても、送信中の結果で壊れない", async () => {
    await database.items.add({ id: uuid(1001), name: "牛乳", quantity: 1, tagIds: [], createdAt: new Date(0), updatedAt: new Date(0) })
    await database.syncQueue.bulkAdd([
      op(1, { entityId: uuid(1001), type: "create", status: "failed", lastError: "forbidden" }),
      op(2, { entityId: uuid(9002), status: "pending" }),
    ])
    const gate = deferred<void>()
    const push = vi.fn(async (input: SyncPushInput) => {
      await gate.promise
      return applyAll(input)
    })
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) } })
    const running = instance.sync()
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1))
    await instance.discardFailed(uuid(1))
    gate.resolve()
    await running
    await instance.sync()
    expect(await database.syncQueue.count()).toBe(0)
    expect(await database.items.get(uuid(1001))).toBeUndefined()
    expect(instance.getState()).toMatchObject({ pendingCount: 0, failedCount: 0, isSyncing: false })
  })

  it("オフライン（pull が失敗）でも破棄は端末の DB を先に変え、件数を数え直す。同期の失敗を投げない", async () => {
    await database.syncQueue.add(op(1, { status: "failed" }))
    const offline = Object.assign(new Error("Failed to fetch"), {})
    const { instance } = engine({ transport: { push: vi.fn(async () => { throw offline }), pull: vi.fn(async () => { throw offline }) } })
    await instance.start()
    await expect(instance.discardFailed(uuid(1))).resolves.toBeUndefined()
    expect(instance.getState().failedCount).toBe(0)
    expect(await database.syncQueue.count()).toBe(0)
  })

  it("破棄を同時に 2 回呼んでも（二度押し）、失敗せず、カーソルは捨てたまま", async () => {
    await database.syncQueue.add(op(1, { status: "failed" }))
    await setMeta(database, "cursor", "c0")
    const { instance } = engine({ transport: { push: vi.fn(applyAll), pull: vi.fn(async () => new Promise<SyncPullOutput>(() => {})) } })
    await Promise.all([instance.discardFailed(uuid(1)), instance.discardFailed(uuid(1))])
    expect(await getMeta(database, "cursor")).toBeUndefined()
    expect(instance.getState().failedCount).toBe(0)
  })
})
