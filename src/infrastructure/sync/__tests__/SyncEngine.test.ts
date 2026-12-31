// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ShoppingMemosDB, type SyncQueueItem } from "@/lib/db"
import { getMeta, setMeta } from "@/lib/db/meta"
import { LocalSyncError } from "@/lib/trpcError"
import { REQUEST_LIMITS } from "@/shared/schemas/limits"
import type { SyncPullInput, SyncPullOutput, SyncPushInput, SyncPushOutput } from "@/shared/schemas/sync"
import { applyServerChanges } from "../applyServerRows"
import { discardFailedOperation } from "../failedOperations"
import { FakeLocks } from "@/test/fakeLocks"
import { flushPromises } from "@/test/settle"
import {
  BACKOFF_MAX_MS,
  PUSH_DEBOUNCE_MS,
  STUCK_RETRY_MS,
  SYNC_START_TIMEOUT_MS,
  SyncEngine,
  classifySyncError,
  pushOutcome,
  type SyncEngineOptions,
} from "../SyncEngine"

const SERVER_TIME = "2026-11-17T10:00:00.000Z"
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`

let database: ShoppingMemosDB
let timers: Array<{ callback: () => void; ms: number }>
let engines: SyncEngine[]

function op(n: number, overrides: Partial<SyncQueueItem> = {}): SyncQueueItem {
  return {
    id: uuid(n),
    seq: n,
    entity: "tag",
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

function trpcError(code: string, httpStatus: number, message = code) {
  return Object.assign(new Error(message), { data: { code, httpStatus } })
}

function engine(overrides: Partial<SyncEngineOptions> = {}) {
  const transport = {
    push: vi.fn(applyAll),
    pull: vi.fn<(input: SyncPullInput) => Promise<SyncPullOutput>>(async () => pullPage()),
  }
  const instance = new SyncEngine({
    db: database,
    transport,
    e2ee: null,
    lockName: "sync-test",
    locks: null,
    setTimer: (callback, ms) => timers.push({ callback, ms }),
    clearTimer: () => {},
    ...overrides,
  })
  engines.push(instance)
  return { instance, transport: (overrides.transport as typeof transport | undefined) ?? transport }
}

const queue = () => database.syncQueue.orderBy("seq").toArray()

beforeEach(() => {
  database = new ShoppingMemosDB(`engine-test-${crypto.randomUUID()}`)
  timers = []
  engines = []
})

afterEach(async () => {
  // タイマーから動かした同期が終わるのを待ってから DB を消す（消した後に書き込むと Unhandled Rejection になる。#232）
  await Promise.all(engines.map((e) => e.stop()))
  vi.restoreAllMocks()
  await database.delete()
})

describe("SyncEngine.push", () => {
  it("積んだ順に送り、applied と duplicate（applied）をキューから消す", async () => {
    await database.syncQueue.bulkAdd([op(2), op(1)])
    const push = vi.fn(async (input: SyncPushInput) => ({
      serverTime: SERVER_TIME,
      results: [
        { opId: input.operations[0].opId, status: "applied" as const },
        { opId: input.operations[1].opId, status: "duplicate" as const, reason: "applied" },
      ],
    }))
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) } })
    await instance.sync()
    expect(push.mock.calls[0][0]).toMatchObject({ protocolVersion: 4, operations: [{ opId: uuid(1) }, { opId: uuid(2) }] })
    expect(push.mock.calls[0][0].operations[0]).toEqual({
      opId: uuid(1), entity: "tag", entityId: uuid(1001), type: "update", clientTime: SERVER_TIME, patch: { name: "t1" },
    })
    expect(await queue()).toEqual([])
    expect(instance.getState()).toMatchObject({ pendingCount: 0, failedCount: 0, isSyncing: false })
  })

  it("100 件ごとに分けて送る", async () => {
    await database.syncQueue.bulkAdd(Array.from({ length: 150 }, (_, i) => op(i + 1)))
    const { instance, transport } = engine()
    await instance.sync()
    expect(transport.push.mock.calls.map((c) => c[0].operations.length)).toEqual([100, 50])
  })

  it("conflict は serverRow をローカルに反映し（tombstone なら消す）、通知する", async () => {
    await database.tags.add({ id: uuid(1001), name: "古い", createdAt: new Date(0), updatedAt: new Date(0) })
    await database.syncQueue.add(op(1))
    const onConflictBatch = vi.fn()
    const push = vi.fn(async () => ({
      serverTime: SERVER_TIME,
      results: [{ opId: uuid(1), status: "conflict" as const, reason: "deleted", serverRow: { id: uuid(1001), deletedAt: new Date() } }],
    }))
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) }, onConflictBatch })
    await instance.sync()
    expect(await database.tags.get(uuid(1001))).toBeUndefined()
    expect(onConflictBatch).toHaveBeenCalledExactlyOnceWith(1)
    expect(await queue()).toEqual([])
  })

  it("partial は最新の行で上書きする。ただし同じエンティティに未送信の操作が残っていれば上書きしない", async () => {
    await database.syncQueue.bulkAdd([op(1), op(2, { entityId: uuid(2001) })])
    await database.syncQueue.add(op(3, { entityId: uuid(2001), status: "failed" }))
    const row = (id: string, name: string) => ({ id, name, groupId: null, createdAt: new Date(0), updatedAt: new Date(1), deletedAt: null })
    let beforeSecondPush: unknown = "not called"
    const push = vi.fn(async (input: SyncPushInput) => {
      if (input.operations.length === 2) {
        // 2 件目を送っている間に、同じエンティティへの新しい操作が積まれた
        await database.syncQueue.add(op(4, { entityId: uuid(2001) }))
      } else {
        beforeSecondPush = await database.tags.get(uuid(2001))
      }
      return {
        serverTime: SERVER_TIME,
        results: input.operations.map((o) => ({
          opId: o.opId, status: "partial" as const, serverRow: row(o.entityId, "サーバー"),
        })),
      }
    })
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) } })
    await instance.sync()
    expect(await database.tags.get(uuid(1001))).toMatchObject({ name: "サーバー" })
    expect((await database.tags.get(uuid(1001)))?.groupId).toBeUndefined()
    // 1 回目の partial では、未送信の op(4) があるので上書きしない
    expect(beforeSecondPush).toBeUndefined()
    // op(4) を送った後の partial では上書きする（未送信の操作がなくなった）
    expect(push).toHaveBeenCalledTimes(2)
    expect(await database.tags.get(uuid(2001))).toMatchObject({ name: "サーバー" })
  })

  it("rejected と duplicate（rejected）は failed にし、件数に出す", async () => {
    await database.syncQueue.bulkAdd([op(1), op(2)])
    const push = vi.fn(async () => ({
      serverTime: SERVER_TIME,
      results: [
        { opId: uuid(1), status: "rejected" as const, reason: "not_found" },
        { opId: uuid(2), status: "duplicate" as const, reason: "rejected:invalid_patch" },
      ],
    }))
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) } })
    await instance.sync()
    expect((await queue()).map((q) => [q.status, q.lastError])).toEqual([
      ["failed", "not_found"],
      ["failed", "rejected:invalid_patch"],
    ])
    expect(instance.getState().failedCount).toBe(2)
  })

  it("duplicate（partial / conflict）はキューから消し、次の pull をカーソルなしで取り直す", async () => {
    await setMeta(database, "cursor", "old")
    await database.syncQueue.add(op(1))
    const push = vi.fn(async () => ({
      serverTime: SERVER_TIME,
      results: [{ opId: uuid(1), status: "duplicate" as const, reason: "partial" }],
    }))
    const pull = vi.fn<(input: SyncPullInput) => Promise<SyncPullOutput>>(async () => pullPage())
    const { instance } = engine({ transport: { push, pull } })
    await instance.sync()
    expect(await queue()).toEqual([])
    expect(pull.mock.calls[0][0].cursor).toBeUndefined()
  })

  it("結果が返らなかった操作は pending に戻し、1 件も返らなければバックオフする（送り続けない）", async () => {
    await database.syncQueue.bulkAdd([op(1), op(2)])
    const push = vi.fn(async () => ({ serverTime: SERVER_TIME, results: [{ opId: uuid(1), status: "applied" as const }] }))
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) } })
    await instance.sync()
    expect(push).toHaveBeenCalledTimes(2)
    expect((await queue()).map((q) => [q.id, q.status])).toEqual([[uuid(2), "pending"]])
    expect(timers.map((t) => t.ms)).toEqual([2000])
    expect(instance.getState().isOnline).toBe(true)
  })

  it.each([
    ["端末の中の失敗（LocalSyncError）", new LocalSyncError("stalled"), true],
    ["応答のない失敗", new TypeError("Failed to fetch"), false],
    ["サーバーの中の失敗（500）", trpcError("INTERNAL_SERVER_ERROR", 500), true],
  ])("%s は再試行し、オフラインと数えるのは応答のないときだけ", async (_name, error, isOnline) => {
    const { instance } = engine({ transport: { push: vi.fn(applyAll), pull: vi.fn().mockRejectedValue(error) } })
    await instance.sync()
    expect(timers.map((t) => t.ms)).toEqual([2000])
    expect(instance.getState().isOnline).toBe(isOnline)
  })

  it("送信中に積まれた変更は、送信中の操作にまとめず別に送る", async () => {
    await database.syncQueue.add(op(1, { patch: { name: "A" } }))
    const { enqueue } = await import("@/infrastructure/local/syncQueue")
    const sent: unknown[] = []
    const push = vi.fn(async (input: SyncPushInput) => {
      sent.push(input.operations.map((o) => o.patch))
      if (sent.length === 1) {
        await enqueue(database, { entity: "tag", entityId: uuid(1001), type: "update", patch: { name: "B" }, clientTime: SERVER_TIME })
      }
      return applyAll(input)
    })
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) } })
    await instance.sync()
    expect(sent).toEqual([[{ name: "A" }], [{ name: "B" }]])
    expect(await queue()).toEqual([])
  })

  it("ネットワークエラーの後に積んだ update は、送った操作にまとめず別の操作として送る", async () => {
    const { enqueue } = await import("@/infrastructure/local/syncQueue")
    await enqueue(database, { entity: "tag", entityId: uuid(1001), type: "update", patch: { name: "A" }, clientTime: SERVER_TIME })
    const push = vi.fn().mockRejectedValueOnce(new TypeError("Failed to fetch")).mockImplementation(applyAll)
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) } })
    await instance.sync()
    await enqueue(database, { entity: "tag", entityId: uuid(1001), type: "update", patch: { name: "B" }, clientTime: SERVER_TIME })
    expect((await queue()).map((q) => q.patch)).toEqual([{ name: "A" }, { name: "B" }])
    await instance.sync()
    expect(push.mock.calls.slice(1).map((c) => c[0].operations.map((o: { patch: unknown }) => o.patch))).toEqual([
      [{ name: "A" }, { name: "B" }],
    ])
  })

  it("結果が返らなかった create の後の delete は、create を消さずに積む", async () => {
    const { enqueue } = await import("@/infrastructure/local/syncQueue")
    await enqueue(database, { entity: "tag", entityId: uuid(1001), type: "create", patch: { name: "A" }, clientTime: SERVER_TIME })
    const push = vi.fn(async () => ({ serverTime: SERVER_TIME, results: [] }))
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) } })
    await instance.sync()
    await enqueue(database, { entity: "tag", entityId: uuid(1001), type: "delete", clientTime: SERVER_TIME })
    expect((await queue()).map((q) => q.type)).toEqual(["create", "delete"])
  })

  it("入力ごと拒否されたら半分ずつに分けて送り直し、拒否された 1 件だけを failed にする", async () => {
    await database.syncQueue.bulkAdd([op(1), op(2), op(3), op(4), op(5)])
    vi.spyOn(console, "error").mockImplementation(() => {})
    const push = vi.fn(async (input: SyncPushInput) => {
      if (input.operations.some((o) => o.opId === uuid(3))) throw trpcError("BAD_REQUEST", 400, "invalid")
      return applyAll(input)
    })
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) } })
    await instance.sync()
    expect((await queue()).map((q) => [q.id, q.status, q.lastError])).toEqual([[uuid(3), "failed", "invalid_input"]])
    expect(push.mock.calls.map((c) => c[0].operations.length)).toEqual([5, 3, 2, 2, 1, 2])
  })

  it("tRPC の形でない 4xx（413 など）も、入力ごとの拒否として扱う", () => {
    const tooLarge = Object.assign(new Error("Payload Too Large"), { meta: { response: { status: 413 } } })
    expect(classifySyncError(tooLarge)).toBe("invalid")
    expect(classifySyncError(Object.assign(new Error("x"), { meta: { response: { status: 502 } } }))).toBe("retry")
  })

  it("再送（duplicate）と拒否（rejected）の後は、カーソルを捨てて次の pull を最初から取る（pull が失敗しても残る）", async () => {
    for (const result of [
      { status: "duplicate" as const, reason: "applied" },
      { status: "rejected" as const, reason: "not_found" },
    ]) {
      await setMeta(database, "cursor", "old")
      await database.syncQueue.add(op(1))
      const push = vi.fn(async () => ({ serverTime: SERVER_TIME, results: [{ opId: uuid(1), ...result }] }))
      const pull = vi.fn<(input: SyncPullInput) => Promise<SyncPullOutput>>().mockRejectedValueOnce(new TypeError("offline"))
      pull.mockResolvedValue(pullPage())
      const { instance } = engine({ transport: { push, pull } })
      await instance.sync()
      expect(await getMeta(database, "cursor")).toBeUndefined()
      await instance.sync()
      expect(pull.mock.calls.map((c) => c[0].cursor)).toEqual([undefined, undefined])
      await database.syncQueue.clear()
    }
  })

  it("前の実行で送信中のまま残った操作も送る", async () => {
    await database.syncQueue.add(op(1, { status: "inflight" }))
    const { instance, transport } = engine()
    await instance.sync()
    expect(transport.push).toHaveBeenCalledTimes(1)
    expect(await queue()).toEqual([])
  })

  it("ネットワークエラーは pending に戻し、2 秒から倍にしながら再試行する。成功したら戻す", async () => {
    await database.syncQueue.add(op(1))
    const push = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"))
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) } })
    await instance.sync()
    expect((await queue())[0]).toMatchObject({ status: "pending", retryCount: 1, attempted: true })
    expect(instance.getState().isOnline).toBe(false)
    timers[0].callback()
    await vi.waitFor(() => expect(timers).toHaveLength(2))
    expect(timers.map((t) => t.ms)).toEqual([2000, 4000])

    push.mockImplementation(applyAll)
    timers[1].callback()
    await vi.waitFor(() => expect(instance.getState().isOnline).toBe(true))
    await instance.sync()
    push.mockRejectedValue(trpcError("INTERNAL_SERVER_ERROR", 500))
    await database.syncQueue.add(op(2))
    await instance.sync()
    expect(timers.at(-1)?.ms).toBe(2000)
  })

  it("push が回数の上限（TOO_MANY_REQUESTS・429）で断られても、キューの操作は残したまま送り直しを予約する (#239)", async () => {
    await database.syncQueue.bulkAdd([op(1), op(2)])
    const push = vi.fn().mockRejectedValue(
      trpcError("TOO_MANY_REQUESTS", 429, "リクエストが多すぎます。しばらくしてからお試しください")
    )
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) } })

    await instance.sync()

    expect(push).toHaveBeenCalledTimes(1)
    expect((await queue()).map((q) => q.status)).toEqual(["pending", "pending"])
    expect(timers.map((t) => t.ms)).toEqual([2000])

    push.mockImplementation(applyAll)
    timers[0].callback()
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(2))
    await vi.waitFor(async () => expect(await queue()).toEqual([]))
  })

  it("再試行の間隔は 5 分で頭打ちにする", async () => {
    await database.syncQueue.add(op(1))
    const push = vi.fn().mockRejectedValue(trpcError("INTERNAL_SERVER_ERROR", 503))
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) } })
    for (let i = 0; i < 10; i++) await instance.sync()
    expect(timers.at(-1)?.ms).toBe(BACKOFF_MAX_MS)
  })

  it("401 はセッション切れにして止まる（再試行しない）", async () => {
    await database.syncQueue.add(op(1))
    const push = vi.fn().mockRejectedValue(trpcError("UNAUTHORIZED", 401))
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) } })
    await instance.sync()
    await instance.sync()
    expect(instance.getState().sessionExpired).toBe(true)
    expect(push).toHaveBeenCalledTimes(1)
    expect(timers).toEqual([])
    expect((await queue())[0].status).toBe("pending")
  })

  it("CLIENT_TOO_OLD は clientTooOld にして止まる（キューは消さない）", async () => {
    await database.syncQueue.add(op(1))
    const push = vi.fn().mockRejectedValue(trpcError("PRECONDITION_FAILED", 412, "CLIENT_TOO_OLD"))
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) } })
    await instance.sync()
    expect(instance.getState().clientTooOld).toBe(true)
    expect(await queue()).toHaveLength(1)
  })

  it.each(["push", "pull"] as const)(
    "%s が CLIENT_TOO_OLD で断られた端末は、キューをそのまま残して送るのをやめ、更新した後に全部送る（#299）",
    async (refused) => {
      if (refused === "push") await database.syncQueue.bulkAdd([op(1), op(2)])
      const tooOld = trpcError("PRECONDITION_FAILED", 412, "CLIENT_TOO_OLD")
      const old = engine()
      old.transport[refused].mockRejectedValue(tooOld)
      await old.instance.sync()
      expect(old.instance.getState().clientTooOld).toBe(true)

      // 断られた後の書き込みも積み続ける。同期し直しても、送らず、消さず、再試行も予約しない
      await database.syncQueue.add(op(3))
      const before = await queue()
      const calls = old.transport.push.mock.calls.length
      await old.instance.sync()
      expect(old.transport.push).toHaveBeenCalledTimes(calls)
      expect(await queue()).toEqual(before)
      expect(before.every((queued) => queued.status === "pending")).toBe(true)
      expect(timers).toEqual([])

      const updated = engine()
      await updated.instance.sync()
      expect(updated.transport.push.mock.calls.flatMap(([input]) => input.operations.map((sent) => sent.opId))).toEqual(
        refused === "push" ? [uuid(1), uuid(2), uuid(3)] : [uuid(3)]
      )
      expect(await queue()).toEqual([])
    }
  )

  it("入力ごと拒否された（BAD_REQUEST）操作は failed にして、キューを止めない", async () => {
    await database.syncQueue.add(op(1))
    const push = vi.fn().mockRejectedValue(trpcError("BAD_REQUEST", 400, "invalid"))
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) } })
    await instance.sync()
    expect((await queue())[0]).toMatchObject({ status: "failed", lastError: "invalid_input" })
    expect(timers).toEqual([])
  })

  it("403・404 など全体が拒否される 4xx では failed にせず、pending のままバックオフで再試行する", async () => {
    await setMeta(database, "cursor", "keep")
    await database.syncQueue.bulkAdd([op(1), op(2)])
    for (const [code, status] of [["FORBIDDEN", 403], ["METHOD_NOT_SUPPORTED", 405]] as const) {
      const push = vi.fn().mockRejectedValue(trpcError(code, status))
      const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) } })
      await instance.sync()
      expect(push).toHaveBeenCalledTimes(1)
      expect((await queue()).map((q) => q.status)).toEqual(["pending", "pending"])
      expect(instance.getState().isOnline).toBe(true)
    }
    // WAF のチャレンジ（tRPC の形でない 403）も同じ
    const html403 = Object.assign(new Error("Forbidden"), { meta: { response: { status: 403 } } })
    const { instance } = engine({ transport: { push: vi.fn().mockRejectedValue(html403), pull: vi.fn(async () => pullPage()) } })
    await instance.sync()
    expect((await queue()).map((q) => q.status)).toEqual(["pending", "pending"])
    expect(timers.map((t) => t.ms)).toEqual([2000, 2000, 2000])
    expect(await getMeta(database, "cursor")).toBe("keep")
  })

  it("serverTime で時計のずれを補正し、保存する", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(SERVER_TIME) - 4000)
    const { instance } = engine()
    await instance.sync()
    expect(instance.getClock().getOffset()).toBe(4000)
    await vi.waitFor(async () => expect(await getMeta(database, "serverTimeOffset")).toBe(4000))
  })
})

describe("端末は版 4 で同期する（#300）", () => {
  it("sync.push と sync.pull の protocolVersion は 4", async () => {
    await database.syncQueue.add(op(1))
    const { instance, transport } = engine()
    await instance.sync()
    expect(transport.push.mock.calls[0][0].protocolVersion).toBe(4)
    expect(transport.pull.mock.calls[0][0].protocolVersion).toBe(4)
  })
})

describe("古い形の完了・取り消しを送る前に補う（#298 の D4）", () => {
  const LIST = uuid(5000)
  const GROUP = uuid(6000)
  const OP_TIME = "2026-11-17T09:00:00.000Z"
  const EARLIER = new Date("2026-11-01T00:00:00.000Z")

  async function seedList(purchasedAt?: Date) {
    await database.lists.add({
      id: LIST, name: "買い物", status: "completed", groupId: GROUP, createdAt: EARLIER, completedAt: purchasedAt, purchasedAt,
    })
  }
  async function seedEntry(id: string, name: string) {
    await database.listItems.add({ id, listId: LIST, name, quantity: 1, tagIds: [], groupId: GROUP, checked: true, createdAt: EARLIER })
  }
  async function seedItem(id: string, name: string, over: { purchasedAt?: Date; groupId?: string; createdAt?: Date } = {}) {
    await database.items.add({
      id, name, quantity: 1, tagIds: [], groupId: GROUP, createdAt: EARLIER, updatedAt: EARLIER, ...over,
    })
  }
  const sentPatch = (push: ReturnType<typeof engine>["transport"]["push"]) => push.mock.calls[0][0].operations[0].patch

  it("更新の前に積んだ完了は送る前にその完了で購入済みにした商品の ID を補う", async () => {
    await seedList(new Date(OP_TIME))
    await seedEntry(uuid(7001), "牛乳")
    await seedItem(uuid(8001), "牛乳", { purchasedAt: new Date(OP_TIME) }) // A: この完了で購入済み
    await seedItem(uuid(8002), "牛乳", { purchasedAt: EARLIER }) // B: 前から購入済み
    await seedItem(uuid(8003), "卵", { purchasedAt: new Date(OP_TIME) }) // C: 名前が違う
    await seedItem(uuid(8004), "牛乳", { purchasedAt: new Date(OP_TIME), groupId: uuid(6001) }) // グループが違う
    await database.syncQueue.add(
      op(1, { entity: "list", entityId: LIST, type: "finishShopping", patch: { location: "店" }, clientTime: OP_TIME })
    )
    const { instance, transport } = engine()
    await instance.sync()
    expect(sentPatch(transport.push)).toEqual({ location: "店", itemIds: [uuid(8001)], checkedEntryIds: [uuid(7001)] })
  })

  it("リストが端末にない古い操作は空の配列で送る", async () => {
    await database.syncQueue.add(op(1, { entity: "list", entityId: LIST, type: "finishShopping", patch: {}, clientTime: OP_TIME }))
    const { instance, transport } = engine()
    await instance.sync()
    expect(sentPatch(transport.push)).toEqual({ itemIds: [], checkedEntryIds: [] })
  })

  it("更新の前に積んだ取り消しも送る前に ID を補う", async () => {
    await database.lists.add({ id: LIST, name: "買い物", status: "in_progress", groupId: GROUP, createdAt: EARLIER })
    await seedEntry(uuid(7001), "牛乳")
    await seedItem(uuid(8001), "牛乳") // A: 未購入
    await seedItem(uuid(8002), "牛乳", { purchasedAt: EARLIER }) // 購入済み（端末では戻していない）
    await seedItem(uuid(8003), "卵")
    await database.syncQueue.add(op(1, { entity: "list", entityId: LIST, type: "revertHistory", patch: {}, clientTime: OP_TIME }))
    const { instance, transport } = engine()
    await instance.sync()
    expect(sentPatch(transport.push)).toEqual({ itemIds: [uuid(8001)] })
  })

  it("取り消しで補う ID は作成日時の新しい順に上限までにする", async () => {
    await database.lists.add({ id: LIST, name: "買い物", status: "in_progress", groupId: GROUP, createdAt: EARLIER })
    await seedEntry(uuid(7001), "牛乳")
    const total = REQUEST_LIMITS.compoundItemIds + 1
    await database.items.bulkAdd(
      Array.from({ length: total }, (_, i) => ({
        id: uuid(10000 + i), name: "牛乳", quantity: 1, tagIds: [], groupId: GROUP,
        createdAt: new Date(EARLIER.getTime() + i * 1000), updatedAt: EARLIER,
      }))
    )
    await database.syncQueue.add(op(1, { entity: "list", entityId: LIST, type: "revertHistory", patch: {}, clientTime: OP_TIME }))
    const { instance, transport } = engine()
    await instance.sync()
    const ids = (sentPatch(transport.push) as { itemIds: string[] }).itemIds
    expect(ids).toHaveLength(REQUEST_LIMITS.compoundItemIds)
    expect(ids).not.toContain(uuid(10000)) // いちばん古いものが外れる
    expect(ids[0]).toBe(uuid(10000 + total - 1))
  })

  it("補った値はキューに書き戻し、再送でも同じ値を送る", async () => {
    await seedList(new Date(OP_TIME))
    await seedEntry(uuid(7001), "牛乳")
    await seedItem(uuid(8001), "牛乳", { purchasedAt: new Date(OP_TIME) })
    await database.syncQueue.add(op(1, { entity: "list", entityId: LIST, type: "finishShopping", patch: {}, clientTime: OP_TIME }))
    const push = vi.fn().mockRejectedValueOnce(new Error("offline")).mockImplementation(applyAll)
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) } })
    await instance.sync()
    // 送れなかった後も、キューの操作は補った値を持つ
    expect((await queue())[0].patch).toEqual({ itemIds: [uuid(8001)], checkedEntryIds: [uuid(7001)] })
    // 端末の DB が変わっても、再送では書き戻した値を送る
    await seedItem(uuid(8009), "牛乳", { purchasedAt: new Date(OP_TIME) })
    await instance.sync()
    expect(push.mock.calls[1][0].operations[0].patch).toEqual({ itemIds: [uuid(8001)], checkedEntryIds: [uuid(7001)] })
  })

  it("完了・取り消しが conflict になったら、カーソルを捨てて次の pull を最初から取る（端末で書き換えたカタログの商品を戻す）", async () => {
    for (const [n, type] of [[1, "finishShopping"], [2, "revertHistory"]] as const) {
      await setMeta(database, "cursor", "c-old")
      const patch = type === "finishShopping" ? { itemIds: [], checkedEntryIds: [] } : { itemIds: [] }
      await database.syncQueue.add(op(n, { entity: "list", entityId: LIST, type, patch, clientTime: OP_TIME }))
      const push = vi.fn(async (input: SyncPushInput) => ({
        serverTime: SERVER_TIME,
        results: input.operations.map((o) => ({ opId: o.opId, status: "conflict" as const, reason: "stale" })),
      }))
      const pull = vi.fn<(input: SyncPullInput) => Promise<SyncPullOutput>>(async () => pullPage())
      const { instance } = engine({ transport: { push, pull } })
      await instance.sync()
      expect(pull.mock.calls[0][0].cursor, type).toBeUndefined()
    }
  })

  it("ほかの操作の conflict ではカーソルを捨てない", async () => {
    await setMeta(database, "cursor", "c-old")
    await database.syncQueue.add(op(1))
    const push = vi.fn(async (input: SyncPushInput) => ({
      serverTime: SERVER_TIME,
      results: input.operations.map((o) => ({ opId: o.opId, status: "conflict" as const, reason: "stale" })),
    }))
    const pull = vi.fn<(input: SyncPullInput) => Promise<SyncPullOutput>>(async () => pullPage())
    const { instance } = engine({ transport: { push, pull } })
    await instance.sync()
    expect(pull.mock.calls[0][0].cursor).toBe("c-old")
  })

  it("itemIds のある操作はそのまま送る", async () => {
    const patch = { itemIds: [uuid(8001)], checkedEntryIds: [] }
    await database.syncQueue.add(op(1, { entity: "list", entityId: LIST, type: "finishShopping", patch, clientTime: OP_TIME }))
    const { instance, transport } = engine()
    await instance.sync()
    expect(sentPatch(transport.push)).toEqual(patch)
  })
})

describe("SyncEngine.pull", () => {
  const tagRow = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
    id, name, userId: "u1", groupId: null, createdAt: new Date(0), updatedAt: new Date(1), deletedAt: null, ...extra,
  })

  it("hasMore が false になるまで続きを取り、カーソルと最終同期を保存する。次の同期は保存したカーソルから", async () => {
    const pull = vi
      .fn()
      .mockResolvedValueOnce(pullPage({ changes: { tags: [tagRow(uuid(1), "a")], items: [], lists: [], listItems: [] }, nextCursor: "p1", hasMore: true }))
      .mockResolvedValueOnce(pullPage({ changes: { tags: [tagRow(uuid(2), "b")], items: [], lists: [], listItems: [] }, nextCursor: "p2" }))
      .mockResolvedValue(pullPage({ nextCursor: "p3" }))
    const { instance } = engine({ transport: { push: vi.fn(applyAll), pull } })
    await instance.sync()
    expect(pull.mock.calls.map((c) => c[0].cursor)).toEqual([undefined, "p1"])
    expect(await database.tags.count()).toBe(2)
    expect(await getMeta(database, "cursor")).toBe("p2")
    expect(instance.getState().lastSyncAt).toBeInstanceOf(Date)
    expect(await getMeta(database, "lastSyncAt")).toBeDefined()

    await instance.sync()
    expect(pull.mock.calls[2][0]).toEqual({ cursor: "p2", protocolVersion: 4 })
  })

  it("行をローカルの形にして入れ、tombstone は消す。削除済みのリストは下のアイテムもまとめて消す", async () => {
    await database.lists.add({ id: uuid(10), name: "消える", status: "in_progress", createdAt: new Date(0) })
    await database.listItems.add({ id: uuid(11), listId: uuid(10), name: "x", quantity: 1, tagIds: [], checked: false, createdAt: new Date(0) })
    await database.tags.add({ id: uuid(12), name: "消える", createdAt: new Date(0), updatedAt: new Date(0) })
    const page = pullPage({
      changes: {
        tags: [tagRow(uuid(12), "消える", { deletedAt: new Date() })],
        items: [{ id: uuid(20), name: "牛乳", quantity: 2, memo: null, tagIds: [uuid(1)], groupId: "g1", purchasedAt: null, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: new Date(5), deletedAt: null, fieldModifiedAt: {}, userId: "u1" }],
        lists: [{ id: uuid(10), name: "消える", status: "in_progress", deletedAt: new Date() }],
        listItems: [{ id: uuid(30), listId: uuid(31), name: "卵", quantity: 1, memo: "L", tagIds: null, checked: true, createdAt: new Date(0), updatedAt: new Date(0), deletedAt: null }],
      },
    })
    const { instance } = engine({ transport: { push: vi.fn(applyAll), pull: vi.fn(async () => page) } })
    await instance.sync()
    expect(await database.items.get(uuid(20))).toEqual({
      id: uuid(20), name: "牛乳", quantity: 2, tagIds: [uuid(1)], groupId: "g1", createdAt: new Date("2026-01-01T00:00:00.000Z"), updatedAt: new Date(5),
    })
    expect(await database.listItems.get(uuid(30))).toMatchObject({ tagIds: [], memo: "L", checked: true })
    expect(await database.lists.get(uuid(10))).toBeUndefined()
    expect(await database.listItems.get(uuid(11))).toBeUndefined()
    expect(await database.tags.get(uuid(12))).toBeUndefined()
  })

  it("未送信（pending / inflight）の操作があるエンティティは上書きしない（failed は上書きする）", async () => {
    for (const n of [1, 2, 3]) {
      await database.tags.add({ id: uuid(n), name: "ローカル", createdAt: new Date(0), updatedAt: new Date(0) })
    }
    await database.syncQueue.bulkAdd([
      op(1, { entityId: uuid(1) }),
      op(2, { entityId: uuid(2), status: "inflight" }),
      op(3, { entityId: uuid(3), status: "failed" }),
    ])
    await applyServerChanges(database, { tags: [1, 2, 3].map((n) => tagRow(uuid(n), "サーバー")) })
    expect((await database.tags.orderBy("id").toArray()).map((t) => t.name)).toEqual(["ローカル", "ローカル", "サーバー"])
  })

  it("60 秒のさかのぼりで重複して届いた行も、同じ行になる（冪等）", async () => {
    const row = tagRow(uuid(1), "a")
    const pull = vi.fn(async () => pullPage({ changes: { tags: [row, row], items: [], lists: [], listItems: [] } }))
    const { instance } = engine({ transport: { push: vi.fn(applyAll), pull } })
    await instance.sync()
    await instance.sync()
    expect(await database.tags.toArray()).toEqual([expect.objectContaining({ id: uuid(1), name: "a" })])
  })

  it("所属グループが変わったら、抜けたグループのデータを消してカーソルなしで取り直す", async () => {
    await setMeta(database, "cursor", "old")
    await setMeta(database, "groupIds", ["g1", "g2"])
    await database.items.add({ id: uuid(1), name: "g1", quantity: 1, tagIds: [], groupId: "g1", createdAt: new Date(0), updatedAt: new Date(0) })
    await database.items.add({ id: uuid(2), name: "g2", quantity: 1, tagIds: [], groupId: "g2", createdAt: new Date(0), updatedAt: new Date(0) })
    const pull = vi.fn<(input: SyncPullInput) => Promise<SyncPullOutput>>(async () => pullPage({ memberships: { groupIds: ["g2", "g3"] }, nextCursor: "new" }))
    const { instance } = engine({ transport: { push: vi.fn(applyAll), pull } })
    await instance.sync()
    expect(pull.mock.calls.map((c) => c[0].cursor)).toEqual(["old", undefined])
    expect((await database.items.toArray()).map((i) => i.groupId)).toEqual(["g2"])
    expect(await getMeta(database, "groupIds")).toEqual(["g2", "g3"])
    expect(await getMeta(database, "cursor")).toBe("new")
  })

  it("リストの商品は、groupId がリストとずれていても、抜けたグループのリストのものだけを消し、未送信の変更は残す", async () => {
    const at = new Date(0)
    const list = (n: number, groupId?: string) => ({ id: uuid(n), name: "l", status: "in_progress" as const, groupId, createdAt: at, updatedAt: at })
    const entry = (n: number, listId: string, groupId?: string) => ({
      id: uuid(n), listId, name: "e", quantity: 1, tagIds: [], groupId, checked: false, createdAt: at, updatedAt: at,
    })
    await setMeta(database, "cursor", "old")
    await setMeta(database, "groupIds", ["g1", "g2"])
    await database.lists.bulkAdd([list(1, "g1"), list(2, "g2"), list(3)])
    await database.listItems.bulkAdd([
      entry(11, uuid(1), "g1"),
      entry(12, uuid(1)), // 抜けたグループのリストにある、ずれた行
      entry(13, uuid(1), "g2"),
      entry(14, uuid(9), "g1"), // リストのない行
      entry(21, uuid(2), "g2"),
      entry(22, uuid(2), "g1"), // 残るリストにある、ずれた行（まだ読める）
      entry(31, uuid(3), "g1"),
      entry(32, uuid(3)),
    ])
    // サーバーに届かず、未送信のまま残る変更
    const unsent = op(1, { entity: "listItem", entityId: uuid(12), patch: { checked: true } })
    await database.syncQueue.add(unsent)
    const push = vi.fn(async (input: SyncPushInput): Promise<SyncPushOutput> => ({
      serverTime: SERVER_TIME,
      results: input.operations.map((o) => ({ opId: o.opId, status: "rejected" as const, reason: "forbidden" })),
    }))
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage({ memberships: { groupIds: ["g2"] } })) } })
    await instance.sync()
    expect((await database.listItems.toArray()).map((e) => e.id).sort()).toEqual([21, 22, 31, 32].map(uuid))
    expect((await database.lists.toArray()).map((l) => l.id).sort()).toEqual([2, 3].map(uuid))
    expect(await queue()).toEqual([expect.objectContaining({ id: unsent.id, entityId: unsent.entityId, patch: unsent.patch })])
  })

  describe("2 ページ目から後で所属グループが変わったとき", () => {
    const item = (n: number, groupId?: string) => ({
      id: uuid(n), name: "i", quantity: 1, tagIds: [], groupId, createdAt: new Date(0), updatedAt: new Date(0),
    })
    /** ページごとの所属グループと行。最後のページだけ hasMore が false */
    function pages(...all: Array<{ groupIds: string[]; items?: unknown[] }>) {
      let sentPages = 0
      return vi.fn<(input: SyncPullInput) => Promise<SyncPullOutput>>(async () => {
        const { groupIds, items = [] } = all[Math.min(sentPages, all.length - 1)]
        sentPages += 1
        return pullPage({
          memberships: { groupIds },
          changes: { tags: [], items: items as SyncPullOutput["changes"]["items"], lists: [], listItems: [] },
          nextCursor: `c${sentPages}`,
          hasMore: sentPages < all.length,
        })
      })
    }
    const cursorsOf = (pull: ReturnType<typeof pages>) => pull.mock.calls.map(([input]) => input.cursor)
    const itemIds = async () => (await database.items.toArray()).map(({ id }) => id).sort()

    it("抜けたグループの行だけを消し、カーソルなしで取り直す。未送信の変更は残す", async () => {
      await setMeta(database, "cursor", "old")
      await setMeta(database, "groupIds", ["g1", "g2"])
      await database.items.bulkAdd([item(1, "g1"), item(2, "g2"), item(3)])
      const pull = pages({ groupIds: ["g1", "g2"], items: [item(4, "g1")] }, { groupIds: ["g2"] }, { groupIds: ["g2"] })
      const unsent = op(1, { entity: "item", entityId: uuid(1), patch: { name: "x" } })
      // push の後、pull の間に積まれた変更
      pull.mockImplementationOnce(async () => {
        await database.syncQueue.add(unsent)
        return pullPage({ memberships: { groupIds: ["g1", "g2"] }, nextCursor: "p1", hasMore: true })
      })
      const { instance } = engine({ transport: { push: vi.fn(applyAll), pull } })
      await instance.sync()
      expect(cursorsOf(pull)).toEqual(["old", "p1", "c1", undefined])
      expect(await itemIds()).toEqual([2, 3].map(uuid))
      expect(await getMeta(database, "groupIds")).toEqual(["g2"])
      expect(await queue()).toEqual([expect.objectContaining({ id: unsent.id, status: "pending", patch: unsent.patch })])
    })

    it("加わったグループの前の行を、カーソルなしで取り直す", async () => {
      await setMeta(database, "cursor", "old")
      await setMeta(database, "groupIds", ["g1"])
      await database.items.add(item(1, "g1"))
      const pull = pages({ groupIds: ["g1"] }, { groupIds: ["g1", "g2"] }, { groupIds: ["g1", "g2"], items: [item(1, "g1"), item(2, "g2")] })
      const { instance } = engine({ transport: { push: vi.fn(applyAll), pull } })
      await instance.sync()
      expect(cursorsOf(pull)).toEqual(["old", "c1", undefined])
      expect(await itemIds()).toEqual([1, 2].map(uuid))
      expect(await getMeta(database, "groupIds")).toEqual(["g1", "g2"])
    })

    it("前回の一覧がない最初の pull でも、途中で抜けたグループの行を消す", async () => {
      const pull = pages({ groupIds: ["g1"], items: [item(1, "g1")] }, { groupIds: [] }, { groupIds: [], items: [item(2)] })
      const { instance } = engine({ transport: { push: vi.fn(applyAll), pull } })
      await instance.sync()
      expect(cursorsOf(pull)).toEqual([undefined, "c1", undefined])
      expect(await itemIds()).toEqual([uuid(2)])
    })

    it("取り直しの前に止まっても、次の同期はカーソルなしで取る", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {})
      await setMeta(database, "cursor", "old")
      await setMeta(database, "groupIds", ["g1"])
      await database.items.add(item(1, "g1"))
      const pull = pages({ groupIds: [] })
        .mockResolvedValueOnce(pullPage({ memberships: { groupIds: ["g1"] }, nextCursor: "p1", hasMore: true }))
        .mockResolvedValueOnce(pullPage({ memberships: { groupIds: [] }, nextCursor: "p2", hasMore: true }))
        .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      const { instance } = engine({ transport: { push: vi.fn(applyAll), pull } })
      await instance.sync()
      expect(await itemIds()).toEqual([])
      expect(await getMeta(database, "cursor")).toBeUndefined()
      await instance.sync()
      expect(cursorsOf(pull)).toEqual(["old", "p1", undefined, undefined])
    })

    it("所属グループが変わらなければ、続きのカーソルのまま最後まで取る", async () => {
      await setMeta(database, "cursor", "old")
      await setMeta(database, "groupIds", ["g1", "g2"])
      const pull = pages({ groupIds: ["g1", "g2"] }, { groupIds: ["g2", "g1"] }, { groupIds: ["g1", "g2"] })
      const { instance } = engine({ transport: { push: vi.fn(applyAll), pull } })
      await instance.sync()
      expect(cursorsOf(pull)).toEqual(["old", "c1", "c2"])
    })
  })

  it("壊れたカーソル（BAD_REQUEST）は捨て、次の同期で最初から取る", async () => {
    await setMeta(database, "cursor", "broken")
    vi.spyOn(console, "error").mockImplementation(() => {})
    const pull = vi.fn().mockRejectedValueOnce(trpcError("BAD_REQUEST", 400)).mockResolvedValue(pullPage())
    const { instance } = engine({ transport: { push: vi.fn(applyAll), pull } })
    await instance.sync()
    expect(await getMeta(database, "cursor")).toBeUndefined()
    await instance.sync()
    expect(pull.mock.calls[1][0].cursor).toBeUndefined()
  })
})

describe("同時実行の防止", () => {
  it("同時に呼んでも 1 本しか走らず、実行中に呼ばれた分は終わった後に 1 回だけ流す", async () => {
    let active = 0
    let maxActive = 0
    const { instance: other } = engine()
    const pull = vi.fn(async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      // 後から始めた別のエンジンの同期が終わるまで待つ（同時に走る実装なら、その間に 2 本目がここへ来る）
      await other.sync()
      active -= 1
      return pullPage()
    })
    const { instance } = engine({ transport: { push: vi.fn(applyAll), pull } })
    await Promise.all([instance.sync(), instance.sync(), instance.sync()])
    expect(maxActive).toBe(1)
    expect(pull).toHaveBeenCalledTimes(2)
  })

  it("タブ間は Web Locks で 1 本にする", async () => {
    const locks = new FakeLocks()
    const { instance, transport } = engine({ locks })
    await instance.sync()
    expect(locks.requests.map((r) => r.name)).toEqual(["sync-test"])
    expect(transport.pull).toHaveBeenCalledTimes(1)
  })

  it("止めた後は同期せず、start でまた動く（StrictMode の再マウント）", async () => {
    const { instance, transport } = engine()
    instance.stop()
    await instance.sync()
    expect(transport.pull).not.toHaveBeenCalled()
    await instance.start()
    await instance.sync()
    expect(transport.pull).toHaveBeenCalledTimes(1)
  })
})

describe("同期を始めるまでの待ちの期限（#354）", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** 偽の時計を進めずに待つ */
  async function until(check: () => boolean) {
    for (let i = 0; i < 1000 && !check(); i++) await new Promise((resolve) => setImmediate(resolve))
    expect(check()).toBe(true)
  }

  /** ほかのページがロックを持っている状態で同期を始め、ロックを待つところまで進める */
  async function waitForHeldLock(overrides: Partial<SyncEngineOptions> = {}) {
    const locks = new FakeLocks()
    const release = locks.hold("sync-test")
    const made = engine({ locks, ...overrides })
    const syncing = made.instance.sync()
    await until(() => locks.requests.length === 1)
    return { ...made, locks, release, syncing }
  }

  it("ロックを取れなければ同期中の表示を止めて push しない", async () => {
    await database.syncQueue.add(op(1))
    const { instance, transport, syncing } = await waitForHeldLock()

    await vi.advanceTimersByTimeAsync(SYNC_START_TIMEOUT_MS - 1)
    expect(instance.getState()).toMatchObject({ isSyncing: true, stuck: false })
    await vi.advanceTimersByTimeAsync(1)
    await syncing

    // オフラインとは数えない
    expect(instance.getState()).toMatchObject({ isSyncing: false, stuck: true, isOnline: true })
    expect(transport.push).not.toHaveBeenCalled()
    expect(transport.pull).not.toHaveBeenCalled()
    expect((await queue()).map((q) => q.status)).toEqual(["pending"])
    expect(timers.map((t) => t.ms)).toEqual([STUCK_RETRY_MS])
  })

  it("期限の後にロックが空けばやり直しで同期する", async () => {
    await database.syncQueue.add(op(1))
    const { instance, transport, release, syncing } = await waitForHeldLock()
    await vi.advanceTimersByTimeAsync(SYNC_START_TIMEOUT_MS)
    await syncing

    release()
    timers[0].callback()
    await until(() => transport.pull.mock.calls.length === 1 && !instance.getState().isSyncing)
    expect(await queue()).toEqual([])
    expect(instance.getState()).toMatchObject({ stuck: false, pendingCount: 0 })
    expect(timers).toHaveLength(1)
  })

  it("ロックを取った後の長い同期は打ち切らない", async () => {
    let finish!: () => void
    const pull = vi.fn(async () => {
      await new Promise<void>((resolve) => (finish = resolve))
      return pullPage()
    })
    const locks = new FakeLocks()
    const { instance } = engine({ locks, transport: { push: vi.fn(applyAll), pull } })
    const syncing = instance.sync()
    await until(() => pull.mock.calls.length === 1)

    await vi.advanceTimersByTimeAsync(SYNC_START_TIMEOUT_MS * 6)
    expect(instance.getState()).toMatchObject({ isSyncing: true, stuck: false })
    void instance.sync()
    await vi.advanceTimersByTimeAsync(SYNC_START_TIMEOUT_MS)
    expect(locks.requests).toHaveLength(1)
    expect(pull).toHaveBeenCalledTimes(1)

    finish()
    await until(() => pull.mock.calls.length === 2)
    finish()
    await syncing
    expect(instance.getState().lastSyncAt).not.toBeNull()
  })

  it("端末の DB の読みが終わらなければロックを取らない", async () => {
    vi.spyOn(database.meta, "get").mockReturnValue(new Promise(() => {}) as never)
    const locks = new FakeLocks()
    const { instance, transport } = engine({ locks })
    const syncing = instance.sync()
    await vi.advanceTimersByTimeAsync(SYNC_START_TIMEOUT_MS)
    await syncing
    expect(locks.requests).toEqual([])
    expect(transport.pull).not.toHaveBeenCalled()
    expect(instance.getState()).toMatchObject({ isSyncing: false, stuck: true, isOnline: true })
    expect(timers.map((t) => t.ms)).toEqual([STUCK_RETRY_MS])
  })

  it("端末の DB の読みが失敗したときは、今までどおり同期に進む", async () => {
    vi.spyOn(database.meta, "get").mockRejectedValueOnce(new Error("idb"))
    const locks = new FakeLocks()
    const { instance, transport } = engine({ locks })
    await instance.sync()
    expect(transport.pull).toHaveBeenCalledTimes(1)
    expect(instance.getState().stuck).toBe(false)
  })

  it("前のバックオフの予約を消してからやり直しを予約し、バックオフの回数は増やさない", async () => {
    const locks = new FakeLocks()
    const clearTimer = vi.fn()
    const pull = vi.fn(async () => Promise.reject(new TypeError("Failed to fetch")))
    const { instance } = engine({ locks, clearTimer, transport: { push: vi.fn(applyAll), pull } })
    await instance.sync()
    expect(timers.map((t) => t.ms)).toEqual([2000])

    const release = locks.hold("sync-test")
    const syncing = instance.sync()
    await until(() => locks.requests.length === 2)
    await vi.advanceTimersByTimeAsync(SYNC_START_TIMEOUT_MS)
    await syncing
    // 1 は、バックオフの予約（setTimer の戻り値）
    expect(clearTimer.mock.calls).toEqual([[1]])

    release()
    await instance.sync()
    expect(timers.map((t) => t.ms)).toEqual([2000, STUCK_RETRY_MS, 4000])
  })

  it("止めた後に期限を過ぎても、やり直しを予約しない", async () => {
    const { instance, syncing } = await waitForHeldLock()
    const stopping = instance.stop()
    await vi.advanceTimersByTimeAsync(SYNC_START_TIMEOUT_MS)
    await Promise.all([stopping, syncing])
    expect(timers).toEqual([])
    expect(instance.getState()).toMatchObject({ isSyncing: false, stuck: false })
  })

  it("待つ間に呼ばれた sync() は、続けて待たずに 30 秒後の予約に任せる", async () => {
    const { instance, locks, syncing } = await waitForHeldLock()
    void instance.sync()
    await vi.advanceTimersByTimeAsync(SYNC_START_TIMEOUT_MS)
    await syncing
    expect(instance.getState().isSyncing).toBe(false)
    expect(locks.requests).toHaveLength(1)
    expect(timers).toHaveLength(1)
  })
})

describe("止める（#232）", () => {
  function gate() {
    let open!: () => void
    const opened = new Promise<void>((resolve) => (open = resolve))
    return { open, opened }
  }

  it("stop は実行中の同期が終わるのを待つ", async () => {
    const { open, opened } = gate()
    const pull = vi.fn(async () => {
      await opened
      return pullPage()
    })
    const { instance } = engine({ transport: { push: vi.fn(applyAll), pull } })
    const syncing = instance.sync()
    await vi.waitFor(() => expect(pull).toHaveBeenCalled())

    let stopped = false
    const stopping = instance.stop().then(() => (stopped = true))
    await flushPromises()
    expect(stopped).toBe(false)

    open()
    await stopping
    expect(instance.getState().isSyncing).toBe(false)
    await syncing
  })

  it("同期の終わりの件数の数え直しの間に呼ばれた sync() も、取りこぼさずにもう 1 回流す", async () => {
    await database.syncQueue.add(op(1))
    let localWrite = true
    const pull = vi.fn(async () => {
      // 同期の途中でローカルに書き込まれた（終わりの数え直しで pendingCount が 0 → 1 になる）
      if (localWrite) await database.syncQueue.add(op(2))
      localWrite = false
      return pullPage()
    })
    const { instance, transport } = engine({ transport: { push: vi.fn(applyAll), pull } })
    let requested = false
    instance.subscribe(() => {
      if (instance.getState().pendingCount === 1 && !requested) {
        requested = true
        void instance.sync()
      }
    })
    await instance.sync()
    expect(requested).toBe(true)
    expect(transport.push).toHaveBeenCalledTimes(2)
    expect(await queue()).toEqual([])
  })

  it("止めた後に DB が閉じられても、タイマーから動かした同期の失敗を Unhandled Rejection にせず、再試行も予約しない", async () => {
    const unhandled = vi.fn()
    process.on("unhandledRejection", unhandled)
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const { open, opened } = gate()
      const pull = vi.fn(async () => {
        await opened
        return pullPage({ changes: { tags: [{ id: uuid(1), name: "t", createdAt: new Date(0), updatedAt: new Date(0) }], items: [], lists: [], listItems: [] } })
      })
      const { instance } = engine({ transport: { push: vi.fn(applyAll), pull } })
      instance.requestSync()
      timers[0].callback()
      await vi.waitFor(() => expect(pull).toHaveBeenCalled())

      const stopping = instance.stop()
      database.close()
      open()
      await stopping
      // 未処理の拒否は、Promise の続きがなくなったときに知らされる
      await flushPromises()

      expect(unhandled).not.toHaveBeenCalled()
      expect(error).not.toHaveBeenCalled()
      expect(timers).toHaveLength(1)
    } finally {
      process.off("unhandledRejection", unhandled)
    }
  })
})

describe("requestSync とその他", () => {
  it("ローカルへの書き込みの後、2 秒のデバウンスで同期する", async () => {
    const { instance, transport } = engine()
    instance.requestSync()
    instance.requestSync()
    expect(timers.map((t) => t.ms)).toEqual([PUSH_DEBOUNCE_MS, PUSH_DEBOUNCE_MS])
    timers[1].callback()
    await vi.waitFor(() => expect(transport.pull).toHaveBeenCalledTimes(1))
  })

  it("start で保存した時計のずれと最終同期を読み込み、件数を数える", async () => {
    await setMeta(database, "serverTimeOffset", 1234)
    await setMeta(database, "lastSyncAt", SERVER_TIME)
    await database.syncQueue.bulkAdd([op(1), op(2, { status: "failed" })])
    const listener = vi.fn()
    const { instance } = engine()
    instance.subscribe(listener)
    await instance.start()
    expect(instance.getClock().getOffset()).toBe(1234)
    expect(instance.getState()).toMatchObject({ lastSyncAt: new Date(SERVER_TIME), pendingCount: 1, failedCount: 1 })
    expect(listener).toHaveBeenCalled()
    instance.setOnline(false)
    expect(instance.getState().isOnline).toBe(false)
  })

  it("エラーの分類", () => {
    expect(classifySyncError(new TypeError("Failed to fetch"))).toBe("retry")
    expect(classifySyncError(trpcError("TOO_MANY_REQUESTS", 429))).toBe("retry")
    expect(classifySyncError(trpcError("UNAUTHORIZED", 401))).toBe("auth")
    expect(classifySyncError(trpcError("PRECONDITION_FAILED", 412, "CLIENT_TOO_OLD"))).toBe("tooOld")
    expect(classifySyncError(trpcError("BAD_REQUEST", 400))).toBe("invalid")
    expect(classifySyncError(trpcError("PRECONDITION_FAILED", 412, "other"))).toBe("retry")
    expect(classifySyncError(trpcError("FORBIDDEN", 403))).toBe("retry")
    expect(classifySyncError(trpcError("NOT_FOUND", 404))).toBe("retry")
  })

  it("push の結果の扱い", () => {
    const r = (status: "applied" | "partial" | "duplicate" | "conflict" | "rejected", reason?: string) => ({ opId: uuid(1), status, reason })
    expect(pushOutcome(r("applied"))).toBe("done")
    expect(pushOutcome(r("conflict", "deleted"))).toBe("done")
    expect(pushOutcome(r("rejected"))).toBe("failed")
    expect(pushOutcome(r("duplicate", "applied"))).toBe("done")
    expect(pushOutcome(r("duplicate", "conflict:deleted"))).toBe("refetch")
    expect(pushOutcome(r("duplicate", "rejected:not_found"))).toBe("failed")
  })
})

describe("所属グループのキャッシュ（#62 O7）", () => {
  const group = (id: string, name: string, memberCount: number) => ({
    id,
    name,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-02T00:00:00.000Z"),
    memberCount,
  })

  async function cachedGroup(id: string, name: string) {
    await database.groups.put({ id, name, ownerId: "", createdAt: new Date(0), updatedAt: new Date(0), memberCount: 1 })
  }

  it("pull の後に所属グループでキャッシュを上書きする", async () => {
    await cachedGroup(uuid(1), "A（古い名前）")
    await cachedGroup(uuid(2), "B")
    const getGroups = vi.fn(async () => [group(uuid(1), "A", 2), group(uuid(3), "C", 3)])
    const { instance } = engine({ transport: { push: vi.fn(applyAll), pull: vi.fn(async () => pullPage()), getGroups } })

    await instance.sync()

    const rows = await database.groups.orderBy("id").toArray()
    expect(rows.map((r) => [r.id, r.name, r.memberCount, r.ownerId])).toEqual([
      [uuid(1), "A", 2, ""],
      [uuid(3), "C", 3, ""],
    ])
    expect(rows[0].createdAt).toEqual(new Date("2026-01-01T00:00:00.000Z"))
  })

  it("グループの一覧の取得に失敗しても同期は終わる", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    await cachedGroup(uuid(1), "A")
    const getGroups = vi.fn(async () => {
      throw new TypeError("Failed to fetch")
    })
    const { instance } = engine({ transport: { push: vi.fn(applyAll), pull: vi.fn(async () => pullPage()), getGroups } })

    await instance.sync()

    expect(instance.getState().lastSyncAt).not.toBeNull()
    expect(await getMeta(database, "lastSyncAt")).toBeDefined()
    expect((await database.groups.toArray()).map((r) => r.name)).toEqual(["A"])
    expect(timers).toEqual([])
  })
})

describe("競合の知らせ（#62 O9 の D9）", () => {
  const conflictWithRow = (n: number) => ({
    opId: uuid(n),
    status: "conflict" as const,
    reason: "stale",
    serverRow: { id: uuid(1000 + n), name: `server${n}`, createdAt: SERVER_TIME, updatedAt: SERVER_TIME },
  })

  it("競合でサーバーの値にすると、件数を 1 回だけ知らせる", async () => {
    await database.tags.add({ id: uuid(1001), name: "端末", createdAt: new Date(0), updatedAt: new Date(0) })
    await database.syncQueue.add(op(1))
    const onConflictBatch = vi.fn()
    const push = vi.fn(async () => ({ serverTime: SERVER_TIME, results: [conflictWithRow(1)] }))
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) }, onConflictBatch })
    await instance.sync()
    expect((await database.tags.get(uuid(1001)))?.name).toBe("server1")
    expect(onConflictBatch).toHaveBeenCalledExactlyOnceWith(1)
  })

  it("サーバーの行のない競合では知らせない", async () => {
    await database.syncQueue.add(op(1))
    const onConflictBatch = vi.fn()
    const push = vi.fn(async () => ({ serverTime: SERVER_TIME, results: [{ opId: uuid(1), status: "conflict" as const, reason: "deleted" }] }))
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) }, onConflictBatch })
    await instance.sync()
    expect(onConflictBatch).not.toHaveBeenCalled()
  })

  it("partial でサーバーの行にしても競合としては知らせない", async () => {
    await database.syncQueue.add(op(1))
    const onConflictBatch = vi.fn()
    const push = vi.fn(async () => ({ serverTime: SERVER_TIME, results: [{ ...conflictWithRow(1), status: "partial" as const }] }))
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) }, onConflictBatch })
    await instance.sync()
    expect(onConflictBatch).not.toHaveBeenCalled()
  })

  it("1 回の同期で競合が複数（バッチをまたいでも）知らせは 1 回", async () => {
    await database.syncQueue.bulkAdd(Array.from({ length: 101 }, (_, i) => op(i + 1)))
    const onConflictBatch = vi.fn()
    // 1 つ目のバッチで 2 件、2 つ目のバッチで 1 件の競合
    const push = vi.fn(async (input: SyncPushInput) => ({
      serverTime: SERVER_TIME,
      results: input.operations.map((o) =>
        [uuid(1), uuid(2), uuid(101)].includes(o.opId)
          ? conflictWithRow(Number(o.opId.slice(-12)))
          : { opId: o.opId, status: "applied" as const }
      ),
    }))
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) }, onConflictBatch })
    await instance.sync()
    expect(push).toHaveBeenCalledTimes(2)
    expect(onConflictBatch).toHaveBeenCalledExactlyOnceWith(3)
  })

  it("送っている間に同じ対象を編集していて、端末の行を置き換えなかった競合は数えない（#311）", async () => {
    await database.tags.add({ id: uuid(1001), name: "端末", createdAt: new Date(0), updatedAt: new Date(0) })
    await database.syncQueue.bulkAdd([op(1), op(2)])
    const onConflictBatch = vi.fn()
    const push = vi.fn(async (input: SyncPushInput) => {
      const isFirst = input.operations.some(({ opId }) => opId === uuid(1))
      if (isFirst) await database.syncQueue.add(op(3, { entityId: uuid(1001) }))
      return {
        serverTime: SERVER_TIME,
        results: input.operations.map(({ opId }) =>
          isFirst ? conflictWithRow(Number(opId.slice(-12))) : { opId, status: "applied" as const }
        ),
      }
    })
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) }, onConflictBatch })
    await instance.sync()
    expect((await database.tags.get(uuid(1001)))?.name).toBe("端末")
    expect((await database.tags.get(uuid(1002)))?.name).toBe("server2")
    expect(onConflictBatch).toHaveBeenCalledExactlyOnceWith(1)
  })

  it("直前の同期で置き換えた件数を読める。次の同期が終わるまで変わらない（#311）", async () => {
    await database.syncQueue.add(op(1))
    const push = vi.fn(async () => ({ serverTime: SERVER_TIME, results: [conflictWithRow(1)] }))
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) } })
    expect(instance.getLastConflictCount()).toBe(0)
    await instance.sync()
    expect(instance.getLastConflictCount()).toBe(1)
    const next = instance.sync()
    expect(instance.getLastConflictCount()).toBe(1)
    await next
    expect(instance.getLastConflictCount()).toBe(0)
  })

  it("次の同期では件数を数え直す", async () => {
    const onConflictBatch = vi.fn()
    const push = vi.fn(async (input: SyncPushInput) => ({
      serverTime: SERVER_TIME,
      results: input.operations.map((o) => conflictWithRow(Number(o.opId.slice(-12)))),
    }))
    const { instance } = engine({ transport: { push, pull: vi.fn(async () => pullPage()) }, onConflictBatch })
    await database.syncQueue.bulkAdd([op(1), op(2)])
    await instance.sync()
    await database.syncQueue.add(op(3))
    await instance.sync()
    expect(onConflictBatch.mock.calls).toEqual([[2], [1]])
  })
})

describe("送信できなかった変更の破棄（#62 O9 の D8）", () => {
  it("discardFailed は変更を破棄し、件数を数え直して同期する", async () => {
    await database.items.add({ id: uuid(1001), name: "牛乳", quantity: 1, tagIds: [], createdAt: new Date(0), updatedAt: new Date(0) })
    await database.syncQueue.add(op(1, { entity: "item", type: "create", patch: { name: "牛乳" }, status: "failed", lastError: "forbidden" }))
    await setMeta(database, "cursor", "c0")
    const { instance, transport } = engine()
    await instance.start()
    expect(instance.getState().failedCount).toBe(1)
    expect(await instance.listFailed()).toEqual([{ opId: uuid(1), label: "牛乳 を追加", reason: "権限がありません" }])

    await instance.discardFailed(uuid(1))
    expect(instance.getState().failedCount).toBe(0)
    expect(await database.items.get(uuid(1001))).toBeUndefined()
    await instance.sync()
    // カーソルを捨てたので、次の pull はカーソルなしで取る
    expect(transport.pull).toHaveBeenCalledWith(expect.objectContaining({ cursor: undefined }))
  })

  it("更新の変更を破棄すると、カーソルを捨てた pull で端末の値がサーバーの値に戻る", async () => {
    await database.items.add({ id: uuid(1001), name: "端末の名前", quantity: 1, tagIds: [], createdAt: new Date(0), updatedAt: new Date(0) })
    await database.syncQueue.add(op(1, { entity: "item", type: "update", patch: { name: "端末の名前" }, status: "failed", lastError: "forbidden" }))
    await setMeta(database, "cursor", "c0")
    const pull = vi.fn(async (input: SyncPullInput) =>
      input.cursor === undefined
        ? pullPage({
            changes: {
              tags: [],
              items: [{ id: uuid(1001), name: "サーバーの名前", quantity: 1, tagIds: [], createdAt: SERVER_TIME, updatedAt: SERVER_TIME, deletedAt: null }],
              lists: [],
              listItems: [],
            },
          })
        : pullPage()
    )
    const { instance } = engine({ transport: { push: vi.fn(applyAll), pull } })
    await instance.discardFailed(uuid(1))
    await instance.sync()
    expect(await queue()).toEqual([])
    expect((await database.items.get(uuid(1001)))?.name).toBe("サーバーの名前")
  })

  it("pull の途中で（ほかのタブなどから）破棄されたら、古いカーソルを書き戻さず最初から取り直す", async () => {
    await database.items.add({ id: uuid(1001), name: "端末の名前", quantity: 1, tagIds: [], createdAt: new Date(0), updatedAt: new Date(0) })
    await database.syncQueue.add(op(1, { entity: "item", type: "update", patch: { name: "端末の名前" }, status: "failed", lastError: "forbidden" }))
    await setMeta(database, "cursor", "c0")
    const serverItem = { id: uuid(1001), name: "サーバーの名前", quantity: 1, tagIds: [], createdAt: SERVER_TIME, updatedAt: SERVER_TIME, deletedAt: null }
    let discardedDuringPull = false
    const pull = vi.fn(async (input: SyncPullInput) => {
      if (!discardedDuringPull) {
        // 1 ページ目を取っている間に、別のところから破棄される（カーソルが消える）
        discardedDuringPull = true
        expect(await discardFailedOperation(database, uuid(1))).toBe(true)
        return pullPage({ nextCursor: "stale" })
      }
      return input.cursor === undefined
        ? pullPage({ changes: { tags: [], items: [serverItem], lists: [], listItems: [] }, nextCursor: "fresh" })
        : pullPage({ nextCursor: "after-fresh" })
    })
    const { instance } = engine({ transport: { push: vi.fn(applyAll), pull } })
    await instance.sync()
    expect(pull.mock.calls.map((c) => c[0].cursor)).toEqual(["c0", undefined])
    expect(await getMeta(database, "cursor")).toBe("fresh")
    expect((await database.items.get(uuid(1001)))?.name).toBe("サーバーの名前")
  })

  it("破棄されていなければ、pull はカーソルの印を変えずにカーソルを書く", async () => {
    await setMeta(database, "cursorEpoch", "e1")
    const { instance, transport } = engine()
    await instance.sync()
    expect(transport.pull).toHaveBeenCalledTimes(1)
    expect(await getMeta(database, "cursor")).toBe("c1")
    expect(await getMeta(database, "cursorEpoch")).toBe("e1")
  })

  it("止めたエンジンでも端末の DB は先に変わる（同期はしない）", async () => {
    await database.syncQueue.add(op(1, { status: "failed" }))
    const { instance, transport } = engine()
    await instance.stop()
    await instance.discardFailed(uuid(1))
    expect(await queue()).toEqual([])
    expect(transport.push).not.toHaveBeenCalled()
  })
})
