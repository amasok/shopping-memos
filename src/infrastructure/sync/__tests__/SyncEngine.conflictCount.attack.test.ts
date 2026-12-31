// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ShoppingMemosDB, type SyncQueueItem } from "@/lib/db"
import type { SyncPullOutput, SyncPushInput, SyncPushOutput } from "@/shared/schemas/sync"
import { SyncEngine } from "../SyncEngine"

/**
 * 競合の件数（getLastConflictCount・onConflictBatch。#311）を壊しにいくテスト
 */

const SERVER_TIME = "2026-11-17T10:00:00.000Z"
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const numberOf = (opId: string) => Number(opId.slice(-12))

const op = (n: number): SyncQueueItem => ({
  id: uuid(n),
  seq: n,
  entity: "tag",
  entityId: uuid(1000 + n),
  type: "update",
  patch: { name: `t${n}` },
  clientTime: SERVER_TIME,
  retryCount: 0,
  status: "pending",
})

const conflict = (opId: string) => ({
  opId,
  status: "conflict" as const,
  reason: "stale",
  serverRow: { id: uuid(1000 + numberOf(opId)), name: "server", createdAt: SERVER_TIME, updatedAt: SERVER_TIME },
})

const allConflict = async (input: SyncPushInput): Promise<SyncPushOutput> => ({
  serverTime: SERVER_TIME,
  results: input.operations.map(({ opId }) => conflict(opId)),
})

const page: SyncPullOutput = {
  serverTime: SERVER_TIME,
  changes: { tags: [], items: [], lists: [], listItems: [] },
  memberships: { groupIds: [] },
  nextCursor: "c1",
  hasMore: false,
}

let db: ShoppingMemosDB
let engine: SyncEngine
const onConflictBatch = vi.fn()

function start(push: (input: SyncPushInput) => Promise<SyncPushOutput>) {
  engine = new SyncEngine({
    db,
    transport: { push, pull: async () => page },
    e2ee: null,
    lockName: "conflict-count",
    locks: null,
    setTimer: () => 0,
    clearTimer: () => {},
    onConflictBatch,
  })
  return engine
}

beforeEach(() => {
  db = new ShoppingMemosDB(`conflict-count-${crypto.randomUUID()}`)
  onConflictBatch.mockReset()
})

afterEach(async () => {
  await engine.stop()
  vi.restoreAllMocks()
  await db.delete()
})

describe("競合の件数（壊しにいく）", () => {
  it("2 つ目のバッチの送信が失敗しても、1 つ目で置き換えた件数は残り、次の同期に持ち越さない", async () => {
    await db.syncQueue.bulkAdd(Array.from({ length: 101 }, (_, i) => op(i + 1)))
    let calls = 0
    start(async (input) => {
      calls += 1
      if (calls === 2) throw new TypeError("Failed to fetch")
      return allConflict(input)
    })
    vi.spyOn(console, "error").mockImplementation(() => {})

    await engine.sync().catch(() => {})

    expect(engine.getLastConflictCount()).toBe(100)
    expect(onConflictBatch).toHaveBeenCalledExactlyOnceWith(100)

    // 残りの 1 件は applied。前の 100 件は数えない
    calls = 0
    onConflictBatch.mockReset()
    start(async (input) => ({
      serverTime: SERVER_TIME,
      results: input.operations.map(({ opId }) => ({ opId, status: "applied" as const })),
    }))
    await engine.sync()
    expect(engine.getLastConflictCount()).toBe(0)
    expect(onConflictBatch).not.toHaveBeenCalled()
  })

  it("同じエンジンで、失敗した同期のあとは前の件数を残さない", async () => {
    await db.syncQueue.add(op(1))
    let isOffline = false
    start(async (input) => {
      if (isOffline) throw new TypeError("Failed to fetch")
      return allConflict(input)
    })
    await engine.sync()
    expect(engine.getLastConflictCount()).toBe(1)

    isOffline = true
    await db.syncQueue.add(op(2))
    vi.spyOn(console, "error").mockImplementation(() => {})
    await engine.sync().catch(() => {})

    expect(engine.getLastConflictCount()).toBe(0)
  })

  it("同期中に呼ばれた sync() の回の分も足して、1 回だけ知らせる", async () => {
    await db.syncQueue.add(op(1))
    let calls = 0
    let second: Promise<void> | undefined
    start(async (input) => {
      calls += 1
      if (calls === 1) {
        await db.syncQueue.add(op(2))
        second = engine.sync()
      }
      return allConflict(input)
    })

    await engine.sync()
    await second

    expect(engine.getLastConflictCount()).toBe(2)
    expect(onConflictBatch).toHaveBeenCalledExactlyOnceWith(2)
  })

  it("競合の行が、後ろのバッチに残っている同じ対象の操作のせいで反映されなければ数えない", async () => {
    // 101 件目は 1 件目と同じ対象。1 つ目のバッチの結果を反映する時点では未送信
    await db.syncQueue.bulkAdd(Array.from({ length: 100 }, (_, i) => op(i + 1)))
    await db.syncQueue.add({ ...op(101), entityId: uuid(1001) })
    start(async (input) => ({
      serverTime: SERVER_TIME,
      results: input.operations.map(({ opId }) =>
        numberOf(opId) === 1 ? conflict(opId) : { opId, status: "applied" as const }
      ),
    }))

    await engine.sync()

    expect(engine.getLastConflictCount()).toBe(0)
    expect(onConflictBatch).not.toHaveBeenCalled()
  })
})
