// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ShoppingMemosDB, type SyncQueueItem } from "@/lib/db"
import { compoundPatchSchemas } from "@/modules/sync/application/pushPatches"
import { REQUEST_LIMITS, TEXT_LIMITS } from "@/shared/schemas/limits"
import {
  syncPushInputSchema,
  type SyncPullInput,
  type SyncPullOutput,
  type SyncPushInput,
  type SyncPushOutput,
} from "@/shared/schemas/sync"
import { SyncEngine, type SyncEngineOptions } from "../SyncEngine"
import { backfillCompoundPatch, needsCompoundBackfill } from "../backfillCompoundPatch"

/**
 * 古い形の完了・取り消しを補う処理の境界（#298 段階 2 の D4）。補ったパッチは版 2 のサーバーの検証を通ること
 */

const SERVER_TIME = "2026-11-17T10:00:00.000Z"
const OP_TIME = "2026-11-17T09:00:00.000Z"
const EARLIER = new Date("2026-11-01T00:00:00.000Z")
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const LIST = uuid(5000)
const GROUP = uuid(6000)

let database: ShoppingMemosDB
let engines: SyncEngine[]

function op(n: number, overrides: Partial<SyncQueueItem> = {}): SyncQueueItem {
  return {
    id: uuid(n), seq: n, entity: "list", entityId: LIST, type: "finishShopping", patch: {}, clientTime: OP_TIME,
    retryCount: 0, status: "pending", ...overrides,
  }
}
const pullPage = (): SyncPullOutput => ({
  serverTime: SERVER_TIME, changes: { tags: [], items: [], lists: [], listItems: [] },
  memberships: { groupIds: [] }, nextCursor: "c1", hasMore: false,
})
const applyAll = async (input: SyncPushInput): Promise<SyncPushOutput> => ({
  serverTime: SERVER_TIME, results: input.operations.map((o) => ({ opId: o.opId, status: "applied" as const })),
})
function engine(push = vi.fn(applyAll)) {
  const transport = { push, pull: vi.fn<(input: SyncPullInput) => Promise<SyncPullOutput>>(async () => pullPage()) }
  const options: SyncEngineOptions = {
    db: database, transport, e2ee: null, lockName: "sync-attack", locks: null, setTimer: () => {}, clearTimer: () => {},
  }
  const instance = new SyncEngine(options)
  engines.push(instance)
  return { instance, push }
}
const queue = () => database.syncQueue.orderBy("seq").toArray()

async function seedList(over: { groupId?: string | null; status?: "in_progress" | "completed"; purchasedAt?: Date } = {}) {
  const { groupId, ...rest } = over
  await database.lists.add({
    id: LIST, name: "買い物", status: "completed", createdAt: EARLIER, ...rest,
    ...(groupId === undefined ? {} : { groupId: groupId as string }),
  })
}
const entry = (id: string, name: string, groupId?: string) =>
  database.listItems.add({ id, listId: LIST, name, quantity: 1, tagIds: [], checked: true, createdAt: EARLIER, ...(groupId ? { groupId } : {}) })
const item = (id: string, name: string, over: Record<string, unknown> = {}) =>
  database.items.add({ id, name, quantity: 1, tagIds: [], createdAt: EARLIER, updatedAt: EARLIER, ...over } as never)

beforeEach(() => {
  database = new ShoppingMemosDB(`backfill-attack-${crypto.randomUUID()}`)
  engines = []
})
afterEach(async () => {
  await Promise.all(engines.map((e) => e.stop()))
  vi.restoreAllMocks()
  await database.delete()
})

/** 送った操作が版 2 の sync.push の入力の検証と複合操作の patch の検証を通ること */
function expectAcceptedByServerV2(input: SyncPushInput) {
  expect(syncPushInputSchema.safeParse(input).success).toBe(true)
  for (const o of input.operations) {
    if (o.type === "finishShopping" || o.type === "revertHistory") {
      expect(compoundPatchSchemas[o.type].safeParse(o.patch ?? {}).success, `${o.type} patch`).toBe(true)
    }
  }
}

describe("補いの境界（groupId・purchasedAt）", () => {
  it("リストの groupId が undefined のとき、groupId が undefined の商品も null の商品も個人として当てる", async () => {
    await seedList({ purchasedAt: new Date(OP_TIME) })
    await entry(uuid(7001), "牛乳")
    await item(uuid(8001), "牛乳", { purchasedAt: new Date(OP_TIME) }) // groupId なし
    await item(uuid(8002), "牛乳", { purchasedAt: new Date(OP_TIME), groupId: null }) // null
    await item(uuid(8003), "牛乳", { purchasedAt: new Date(OP_TIME), groupId: GROUP }) // グループの商品は外す
    await database.syncQueue.add(op(1))
    const { instance, push } = engine()
    await instance.sync()
    const patch = push.mock.calls[0][0].operations[0].patch as { itemIds: string[] }
    expect([...patch.itemIds].sort()).toEqual([uuid(8001), uuid(8002)])
    expectAcceptedByServerV2(push.mock.calls[0][0])
  })

  it("グループのリストは、個人の同名の商品を外す", async () => {
    await seedList({ groupId: GROUP, purchasedAt: new Date(OP_TIME) })
    await entry(uuid(7001), "牛乳", GROUP)
    await item(uuid(8001), "牛乳", { purchasedAt: new Date(OP_TIME) })
    await item(uuid(8002), "牛乳", { purchasedAt: new Date(OP_TIME), groupId: GROUP })
    await database.syncQueue.add(op(1))
    const { instance, push } = engine()
    await instance.sync()
    expect((push.mock.calls[0][0].operations[0].patch as { itemIds: string[] }).itemIds).toEqual([uuid(8002)])
  })

  it("purchasedAt が文字列の古いデータも、操作の時刻と同じなら当て、読めない文字列・未購入は外す", async () => {
    await seedList({ purchasedAt: new Date(OP_TIME) })
    await entry(uuid(7001), "牛乳")
    await item(uuid(8001), "牛乳", { purchasedAt: OP_TIME }) // 文字列で一致
    await item(uuid(8002), "牛乳", { purchasedAt: "2026-11-17T18:00:00.000+09:00" }) // 同じ時刻の別表記
    await item(uuid(8003), "牛乳", { purchasedAt: "not-a-date" }) // NaN
    await item(uuid(8004), "牛乳", { purchasedAt: null }) // null
    await item(uuid(8005), "牛乳", { purchasedAt: "2026-11-17T09:00:00.001Z" }) // 1ms ずれ
    await database.syncQueue.add(op(1))
    const { instance, push } = engine()
    await instance.sync()
    const patch = push.mock.calls[0][0].operations[0].patch as { itemIds: string[] }
    expect([...patch.itemIds].sort()).toEqual([uuid(8001), uuid(8002)])
  })

  it("clientTime が読めない操作でも例外にせず、空の itemIds で送る", async () => {
    await seedList()
    await entry(uuid(7001), "牛乳")
    await item(uuid(8001), "牛乳", { purchasedAt: "not-a-date" })
    await database.syncQueue.add(op(1, { clientTime: "garbage" }))
    const { instance, push } = engine()
    await instance.sync()
    expect((push.mock.calls[0][0].operations[0].patch as { itemIds: string[] }).itemIds).toEqual([])
  })

  it("取り消しは purchasedAt が null・undefined・文字列の混在でも未購入の商品だけ補う", async () => {
    await seedList({ status: "in_progress" })
    await entry(uuid(7001), "牛乳")
    await item(uuid(8001), "牛乳")
    await item(uuid(8002), "牛乳", { purchasedAt: null })
    await item(uuid(8003), "牛乳", { purchasedAt: "2026-11-01T00:00:00.000Z" })
    await item(uuid(8004), "牛乳", { createdAt: "2026-10-01T00:00:00.000Z" }) // createdAt が文字列
    await database.syncQueue.add(op(1, { type: "revertHistory" }))
    const { instance, push } = engine()
    await instance.sync()
    const patch = push.mock.calls[0][0].operations[0].patch as { itemIds: string[] }
    expect([...patch.itemIds].sort()).toEqual([uuid(8001), uuid(8002), uuid(8004)])
    expectAcceptedByServerV2(push.mock.calls[0][0])
  })

  it("リストが端末から消えている完了・取り消しは、空の配列で版 2 の検証を通る形にして送る", async () => {
    await database.syncQueue.bulkAdd([op(1), op(2, { type: "revertHistory", entityId: uuid(5001) })])
    const { instance, push } = engine()
    await instance.sync()
    const ops = push.mock.calls[0][0].operations
    expect(ops[0].patch).toEqual({ itemIds: [], checkedEntryIds: [] })
    expect(ops[1].patch).toEqual({ itemIds: [] })
    expectAcceptedByServerV2(push.mock.calls[0][0])
  })

  it("location は補っても消えず、null でも版 2 の検証を通る", async () => {
    await seedList({ purchasedAt: new Date(OP_TIME) })
    await database.syncQueue.bulkAdd([
      op(1, { patch: { location: null } }),
      op(2, { patch: { location: "あ".repeat(TEXT_LIMITS.location) }, entityId: uuid(5001) }),
    ])
    const { instance, push } = engine()
    await instance.sync()
    const ops = push.mock.calls[0][0].operations
    expect(ops[0].patch).toMatchObject({ location: null, itemIds: [] })
    expect((ops[1].patch as { location: string }).location).toHaveLength(TEXT_LIMITS.location)
    expectAcceptedByServerV2(push.mock.calls[0][0])
  })
})

describe("補いの上限", () => {
  it("完了の itemIds・checkedEntryIds は上限ちょうどならそのまま、上限 + 1 なら上限までに切り、版 2 の検証を通る", async () => {
    await seedList({ purchasedAt: new Date(OP_TIME) })
    const total = REQUEST_LIMITS.compoundItemIds + 1
    await database.listItems.bulkAdd(
      Array.from({ length: total }, (_, i) => ({
        id: uuid(20000 + i), listId: LIST, name: "牛乳", quantity: 1, tagIds: [], checked: true, createdAt: EARLIER,
      }))
    )
    await database.items.bulkAdd(
      Array.from({ length: total }, (_, i) => ({
        id: uuid(30000 + i), name: "牛乳", quantity: 1, tagIds: [], createdAt: EARLIER, updatedAt: EARLIER, purchasedAt: new Date(OP_TIME),
      }))
    )
    await database.syncQueue.add(op(1, { patch: { location: "あ".repeat(TEXT_LIMITS.location) } }))
    const { instance, push } = engine()
    await instance.sync()
    const patch = push.mock.calls[0][0].operations[0].patch as { itemIds: string[]; checkedEntryIds: string[] }
    expect(patch.itemIds).toHaveLength(REQUEST_LIMITS.compoundItemIds)
    expect(patch.checkedEntryIds).toHaveLength(REQUEST_LIMITS.compoundItemIds)
    expectAcceptedByServerV2(push.mock.calls[0][0])
  }, 30000)
})

describe("キューの順序と同時に積まれる操作", () => {
  it("取り消しの後に完了が続くキューは、順序を保ったまま両方に補う", async () => {
    await seedList({ purchasedAt: new Date(OP_TIME) })
    await entry(uuid(7001), "牛乳")
    await item(uuid(8001), "牛乳", { purchasedAt: new Date(OP_TIME) })
    await item(uuid(8002), "卵")
    await database.syncQueue.bulkAdd([
      op(1, { type: "revertHistory", clientTime: "2026-11-16T09:00:00.000Z" }),
      op(2, { type: "finishShopping" }),
    ])
    const { instance, push } = engine()
    await instance.sync()
    const ops = push.mock.calls[0][0].operations
    expect(ops.map((o) => o.type)).toEqual(["revertHistory", "finishShopping"])
    expect(ops[1].patch).toEqual({ itemIds: [uuid(8001)], checkedEntryIds: [uuid(7001)] })
    expect((ops[0].patch as { itemIds: string[] }).itemIds).toEqual([]) // 牛乳は完了で購入済み。卵はリストにない
    expectAcceptedByServerV2(push.mock.calls[0][0])
  })

  it("複合操作でない操作は patch に触れず、補う対象外のものと混ざっても順序が変わらない", async () => {
    await seedList()
    await database.syncQueue.bulkAdd([
      op(1, { entity: "tag", entityId: uuid(1), type: "update", patch: { name: "t" } }),
      op(2),
      op(3, { entity: "item", entityId: uuid(2), type: "delete", patch: undefined }),
    ])
    const { instance, push } = engine()
    await instance.sync()
    const ops = push.mock.calls[0][0].operations
    expect(ops.map((o) => o.opId)).toEqual([uuid(1), uuid(2), uuid(3)])
    expect(ops[0].patch).toEqual({ name: "t" })
    expect(ops[2].patch).toBeUndefined()
  })

  it("送信中に積まれた古い形の操作は、次の同期で補ってから送る。送信中の操作は補い直さない", async () => {
    await seedList({ purchasedAt: new Date(OP_TIME) })
    await entry(uuid(7001), "牛乳")
    await item(uuid(8001), "牛乳", { purchasedAt: new Date(OP_TIME) })
    await database.syncQueue.add(op(1))
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    const push = vi.fn(async (input: SyncPushInput) => {
      if (push.mock.calls.length === 1) await gate
      return applyAll(input)
    })
    const { instance } = engine(push)
    const first = instance.sync()
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1))
    // 送信中に、別の古い形の操作と、新しい端末の DB の変更
    await item(uuid(8009), "牛乳", { purchasedAt: new Date(OP_TIME) })
    await database.syncQueue.add(op(2, { type: "revertHistory", clientTime: "2026-11-18T00:00:00.000Z" }))
    release()
    await first
    await instance.sync()
    expect(push.mock.calls[0][0].operations).toHaveLength(1)
    expect(push.mock.calls[0][0].operations[0].patch).toEqual({ itemIds: [uuid(8001)], checkedEntryIds: [uuid(7001)] })
    const second = push.mock.calls[1][0].operations
    expect(second.map((o) => o.opId)).toEqual([uuid(2)])
    expectAcceptedByServerV2(push.mock.calls[1][0])
    expect(await queue()).toEqual([])
  })

  it("サーバーが 5xx で断ったあとの再送は、補った値のまま送り、版 2 の検証を通る", async () => {
    await seedList({ purchasedAt: new Date(OP_TIME) })
    await entry(uuid(7001), "牛乳")
    await item(uuid(8001), "牛乳", { purchasedAt: new Date(OP_TIME) })
    await database.syncQueue.add(op(1))
    const push = vi.fn().mockRejectedValueOnce(Object.assign(new Error("boom"), { data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 } })).mockImplementation(applyAll)
    const { instance } = engine(push)
    await instance.sync()
    await database.items.update(uuid(8001), { purchasedAt: EARLIER }) // 端末側が後から変わっても
    await instance.sync()
    expect(push).toHaveBeenCalledTimes(2)
    expect(push.mock.calls[1][0].operations[0].patch).toEqual({ itemIds: [uuid(8001)], checkedEntryIds: [uuid(7001)] })
    expectAcceptedByServerV2(push.mock.calls[1][0])
  })
})

describe("needsCompoundBackfill", () => {
  it("itemIds が配列でない（null・文字列・undefined）完了・取り消しだけが対象で、リスト以外・ほかの種類は対象外", () => {
    expect(needsCompoundBackfill(op(1, { patch: { itemIds: null } }))).toBe(true)
    expect(needsCompoundBackfill(op(1, { patch: { itemIds: "x" } }))).toBe(true)
    expect(needsCompoundBackfill(op(1, { patch: undefined }))).toBe(true)
    expect(needsCompoundBackfill(op(1, { type: "revertHistory", patch: {} }))).toBe(true)
    expect(needsCompoundBackfill(op(1, { patch: { itemIds: [] } }))).toBe(false)
    expect(needsCompoundBackfill(op(1, { type: "update" }))).toBe(false)
    expect(needsCompoundBackfill(op(1, { entity: "item", type: "finishShopping" }))).toBe(false)
  })

  it("itemIds が配列で null の patch を補うと、元の patch の location を残して配列にする", async () => {
    await seedList()
    const patch = await backfillCompoundPatch(database, op(1, { patch: { location: "店", itemIds: null } }), (_, rows) => [...rows])
    expect(patch).toEqual({ location: "店", itemIds: [], checkedEntryIds: [] })
  })
})
