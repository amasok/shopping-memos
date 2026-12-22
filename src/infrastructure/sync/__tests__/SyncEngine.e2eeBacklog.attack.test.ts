// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ShoppingMemosDB, type SyncQueueItem } from "@/lib/db"
import { createE2eeSession } from "@/modules/e2ee/application/client/e2eeSession"
import { createFakeKeys, createFakeServer } from "@/modules/e2ee/application/client/__tests__/fakeE2eeServer"
import type { SyncPullOutput, SyncPushInput, SyncPushOutput } from "@/shared/schemas/sync"
import { SyncEngine } from "../SyncEngine"

/** 未送信の操作がたまった端末（オフラインで長く使った後）の push（#299） */
const TIME = "2026-12-22T10:00:00.000Z"
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
let database: ShoppingMemosDB

beforeEach(() => {
  database = new ShoppingMemosDB(`engine-backlog-${crypto.randomUUID()}`)
})
afterEach(() => database.delete())

describe("未送信の操作が多いとき", () => {
  it.each([30, 100, 150])("暗号化を始めた利用者の %i 件の操作が、e1 で全部送られる", async (count) => {
    const server = createFakeServer()
    const device = await createFakeKeys()
    const session = createE2eeSession({ userId: uuid(0), api: server.api, keys: device.keys })
    const push = vi.fn(async (input: SyncPushInput): Promise<SyncPushOutput> => ({
      serverTime: TIME,
      results: input.operations.map((o) => ({ opId: o.opId, status: "applied" as const })),
    }))
    const pull = vi.fn(async () => ({
      changes: { tags: [], items: [], lists: [], listItems: [] },
      nextCursor: "c1", hasMore: false, serverTime: TIME, memberships: { groupIds: [] },
    }) as SyncPullOutput)
    const engine = new SyncEngine({
      db: database, transport: { push, pull }, e2ee: session, lockName: "backlog", locks: null, setTimer: () => 0, clearTimer: () => {},
    })
    await database.syncQueue.bulkAdd(
      Array.from({ length: count }, (_, i) => ({
        id: uuid(1000 + i), seq: i + 1, entity: "item", entityId: uuid(i + 1), type: "create",
        patch: { name: `秘密${i}`, quantity: 1, tagIds: [] }, clientTime: TIME, status: "pending", retryCount: 0, createdAt: new Date(TIME),
      }) as SyncQueueItem)
    )

    await engine.sync()
    await engine.stop()

    expect(push.mock.calls.flatMap(([input]) => input.operations)).toHaveLength(count)
    expect(JSON.stringify(push.mock.calls)).not.toContain("秘密")
    expect(await database.syncQueue.count()).toBe(0)
  })
})
