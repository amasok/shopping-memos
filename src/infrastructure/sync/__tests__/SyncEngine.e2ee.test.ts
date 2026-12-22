// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ShoppingMemosDB, type SyncQueueItem } from "@/lib/db"
import { getMeta, setMeta } from "@/lib/db/meta"
import { createE2eeSession } from "@/modules/e2ee/application/client/e2eeSession"
import { createFakeKeys, createFakeServer, type ServerRow } from "@/modules/e2ee/application/client/__tests__/fakeE2eeServer"
import { openRecord, sealRecord, UNREADABLE_TEXT } from "@/modules/e2ee/application/client/recordCipher"
import { generateDataKey, importAesKey, type ValueKey } from "@/modules/e2ee/domain/crypto"
import { queryItems } from "@/hooks/data/catalogQueries"
import type { SyncPullOutput, SyncPushInput, SyncPushOutput } from "@/shared/schemas/sync"
import { SyncEngine } from "../SyncEngine"

/** 同期の境界での暗号化と移行（#299 の 3.3・3.6） */
const USER = "11111111-1111-4111-8111-111111111111"
const GROUP = "22222222-2222-4222-8222-222222222222"
const TIME = "2026-12-22T10:00:00.000Z"
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const ITEM = uuid(1)
const LIST = uuid(2)

let database: ShoppingMemosDB
let engines: SyncEngine[] = []

const queueOp = (n: number, over: Partial<SyncQueueItem>): SyncQueueItem =>
  ({
    id: uuid(100 + n), seq: n, entity: "item", entityId: ITEM, type: "create", patch: { name: "牛乳", quantity: 1, tagIds: [] },
    clientTime: TIME, status: "pending", retryCount: 0, createdAt: new Date(TIME), ...over,
  }) as SyncQueueItem
const itemRow = (over: Record<string, unknown> = {}) => ({
  id: ITEM, name: "牛乳", quantity: 1, memo: null, tagIds: [], groupId: null, createdAt: TIME, updatedAt: TIME, deletedAt: null, purchasedAt: null, ...over,
})
const page = (changes: Partial<SyncPullOutput["changes"]> = {}, over: Partial<SyncPullOutput> = {}): SyncPullOutput =>
  ({
    changes: { tags: [], items: [], lists: [], listItems: [], ...changes },
    nextCursor: "c1", hasMore: false, serverTime: TIME, memberships: { groupIds: [GROUP] }, ...over,
  }) as SyncPullOutput
const applyAll = async (input: SyncPushInput): Promise<SyncPushOutput> => ({
  serverTime: TIME,
  results: input.operations.map((o) => ({ opId: o.opId, status: "applied" as const })),
})

async function setup(rows: ServerRow[] = [], version = 1) {
  const server = createFakeServer(rows)
  const device = await createFakeKeys(version)
  const session = createE2eeSession({ userId: USER, api: server.api, keys: device.keys })
  const push = vi.fn(applyAll)
  const pull = vi.fn(async () => page())
  const instance = new SyncEngine({
    db: database, transport: { push, pull }, e2ee: session, lockName: "e2ee", locks: null, setTimer: () => 0, clearTimer: () => {},
  })
  engines.push(instance)
  return { server, device, session, push, pull, instance }
}
const sentPatches = (push: { mock: { calls: Array<[SyncPushInput]> } }) =>
  push.mock.calls.flatMap(([input]) => input.operations.map((o) => (o as { patch?: Record<string, unknown> }).patch ?? {}))
/** 画面に出る商品の名前 */
const shownNames = async (key: ValueKey) => {
  const items = await queryItems({ db: database, queue: true, openKey: () => key }, { groupId: undefined })
  return Object.fromEntries(items.map((item) => [item.id, item.name]))
}

beforeEach(() => {
  database = new ShoppingMemosDB(`engine-e2ee-${crypto.randomUUID()}`)
  engines = []
})
afterEach(async () => {
  for (const engine of engines) await engine.stop()
  vi.restoreAllMocks()
  await database.delete()
})

describe("送る値", () => {
  it("暗号化を始めてから、前に積んだ個人の平文を e1 に書き換えて送る。グループの行は平文", async () => {
    const { server, device, push, instance } = await setup()
    const order: string[] = []
    server.api.startEncryption.mockImplementationOnce(async () => {
      order.push("start")
      server.state.keySet!.encryptionStartedAt = new Date()
    })
    push.mockImplementation(async (input) => {
      order.push("push")
      return applyAll(input)
    })
    await database.syncQueue.bulkAdd([
      queueOp(1, {}),
      queueOp(2, { entityId: uuid(3), patch: { name: "卵", groupId: GROUP, quantity: 1, tagIds: [] }, groupScoped: true }),
      queueOp(3, { entity: "list", entityId: LIST, patch: { name: "みんなの", groupId: GROUP }, groupScoped: true }),
      queueOp(4, { entity: "listItem", entityId: uuid(4), patch: { listId: LIST, name: "パン", quantity: 1, tagIds: [] } }),
    ])
    await instance.sync()
    expect(order).toEqual(["start", "push"])
    const patches = sentPatches(push)
    expect(await openRecord(device.state.key!, "items", ITEM, patches[0], true)).toMatchObject({ name: "牛乳" })
    expect(String(patches[0].name)).toMatch(/^e1\.p1\./)
    expect(patches.slice(1).map((patch) => patch.name)).toEqual(["卵", "みんなの", "パン"])
    expect(await database.syncQueue.count()).toBe(0)
  })

  it("送っている間に別のタブが平文を積んでも、平文では送らない", async () => {
    const { push, instance } = await setup()
    await database.syncQueue.add(queueOp(1, {}))
    push.mockImplementationOnce(async (input) => {
      await database.syncQueue.add(queueOp(2, { entityId: uuid(3), patch: { name: "豆腐", quantity: 1, tagIds: [] } }))
      return applyAll(input)
    })
    await instance.sync()
    await instance.sync()
    const names = sentPatches(push).map((patch) => String(patch.name))
    expect(names).toHaveLength(2)
    for (const name of names) expect(name).toMatch(/^e1\./)
  })

  it("送れなかった変更（failed）の平文も e1 に書き換える", async () => {
    const { instance } = await setup()
    await database.syncQueue.add(queueOp(1, { status: "failed", lastError: "x" }))
    await instance.sync()
    expect(JSON.stringify(await database.syncQueue.toArray())).not.toContain("牛乳")
  })

  it("暗号化を始めたと知らない端末は、鍵が閉じている間は同期を止め、開くと送る", async () => {
    const { device, server, push, pull, instance } = await setup()
    device.state.key = null
    await database.syncQueue.add(queueOp(1, {}))
    await instance.sync()
    expect(push).not.toHaveBeenCalled()
    expect(pull).not.toHaveBeenCalled()
    expect(server.api.getKeySet).not.toHaveBeenCalled()
    expect(await database.syncQueue.count()).toBe(1)
    await device.reopen()
    await instance.sync()
    expect(String(sentPatches(push)[0].name)).toMatch(/^e1\./)
  })

  it("暗号化の開始が失敗したら、平文を送らない", async () => {
    const { server, push, instance } = await setup()
    server.api.startEncryption.mockRejectedValue(new TypeError("Failed to fetch"))
    await database.syncQueue.add(queueOp(1, {}))
    await instance.sync()
    expect(push).not.toHaveBeenCalled()
    expect((await database.syncQueue.toArray())[0].status).toBe("pending")
  })

  it("サーバーが新しい開始を止めている間は、平文のまま同期し、移行しない", async () => {
    const { server, push, instance } = await setup()
    server.state.canStart = false
    await database.syncQueue.add(queueOp(1, {}))
    await instance.sync()
    expect(sentPatches(push)[0].name).toBe("牛乳")
    expect(server.api.pendingRows).not.toHaveBeenCalled()
  })

  it("前に積んだ平文の操作は、ほかの端末の移行の後も e1 で届く", async () => {
    const { server, push, instance } = await setup()
    server.state.keySet!.encryptionStartedAt = new Date()
    server.state.keySet!.migratedAt = new Date()
    await database.syncQueue.add(queueOp(1, { type: "update", patch: { name: "豆乳" } }))
    await instance.sync()
    expect(String(sentPatches(push)[0].name)).toMatch(/^e1\./)
  })
})

describe("受けた値", () => {
  it("e1 の値はそのまま端末の DB に入れ、読むときに解く。解けない値は「（読めない値）」と出す", async () => {
    const { device, pull, instance } = await setup()
    const other = { version: 1, key: await importAesKey(generateDataKey()) }
    const good = await sealRecord(device.state.key!, "items", ITEM, itemRow())
    const bad = await sealRecord(other, "items", uuid(5), itemRow({ id: uuid(5) }))
    // ほかの行の値を写したもの（AAD が違う）
    const moved = { ...good, id: uuid(6) }
    pull.mockResolvedValue(page({ items: [good, bad, moved] as never }))
    await instance.sync()
    expect((await database.items.get(ITEM))?.name).toBe(good.name)
    const names = await shownNames(device.state.key!)
    expect(names).toEqual({ [ITEM]: "牛乳", [uuid(5)]: UNREADABLE_TEXT, [uuid(6)]: UNREADABLE_TEXT })
  })

  it("移行済みと知っている端末は、個人の行の平文を受け入れない。グループの行は受け入れる", async () => {
    const { server, pull, instance } = await setup()
    server.state.keySet!.encryptionStartedAt = new Date()
    server.state.keySet!.migratedAt = new Date()
    pull.mockResolvedValue(
      page({ items: [itemRow({ name: "偽物" }), itemRow({ id: uuid(5), name: "卵", groupId: GROUP })] as never })
    )
    await instance.sync()
    expect((await database.items.get(ITEM))?.name).toBe(UNREADABLE_TEXT)
    expect((await database.items.get(uuid(5)))?.name).toBe("卵")
  })

  it("グループを消すとその行は個人の行として移行される（移行済みが取り消されたら平文を受け、続きを流す）", async () => {
    const rows: ServerRow[] = [{ table: "items", id: ITEM, updatedAt: TIME, values: { name: "牛乳" } }]
    const { server, device, pull, instance } = await setup(rows)
    server.state.keySet!.encryptionStartedAt = new Date()
    server.state.keySet!.migratedAt = new Date()
    await instance.sync()
    expect(server.api.reencrypt).not.toHaveBeenCalled()

    // グループが消えて、サーバーが移行済みを取り消した
    server.state.keySet!.migratedAt = null
    pull.mockResolvedValue(page({ items: [itemRow()] as never }))
    await instance.sync()
    expect(await shownNames(device.state.key!)).toEqual({ [ITEM]: "牛乳" })
    expect(await openRecord(device.state.key!, "items", ITEM, rows[0].values, true)).toEqual({ name: "牛乳" })
    expect(server.state.keySet!.migratedAt).not.toBeNull()
  })
})

describe("鍵の世代が変わったとき", () => {
  it("作り直した後のほかの端末は古い鍵で書けず、端末の値を残したまま解除に戻る", async () => {
    const { server, device, push, pull, instance } = await setup()
    const key = device.state.key!
    await instance.sync()
    pull.mockClear()
    await database.items.add({ id: ITEM, name: "牛乳", quantity: 1, tagIds: [], createdAt: new Date(TIME), updatedAt: new Date(TIME) })
    await database.syncQueue.add(queueOp(1, { type: "update", patch: { name: "豆乳" } }))
    await setMeta(database, "cursor", "c1")
    server.state.keySet!.generation = 2
    const newer = { version: 2, key: await importAesKey(generateDataKey()) }
    const serverRow = await sealRecord(newer, "items", ITEM, itemRow({ name: "別の名前" }))
    push.mockImplementation(async (input) => ({
      serverTime: TIME,
      e2eeGeneration: 2,
      results: input.operations.map((o) => ({ opId: o.opId, status: "conflict" as const, reason: "stale", serverRow })),
    }) as unknown as SyncPushOutput)
    await instance.sync()
    expect(device.keys.discard).toHaveBeenCalledWith(USER)
    expect(pull).not.toHaveBeenCalled()
    expect(await shownNames(key)).toEqual({ [ITEM]: "牛乳" })
    expect(await getMeta(database, "cursor")).toBeUndefined()
  })

  it("pull の世代が違えば、受けた行を反映しない", async () => {
    const { server, device, pull, instance } = await setup()
    const key = device.state.key!
    await database.items.add({ id: ITEM, name: "牛乳", quantity: 1, tagIds: [], createdAt: new Date(TIME), updatedAt: new Date(TIME) })
    pull.mockImplementation(async () => {
      server.state.keySet!.generation = 2
      return page({ items: [itemRow({ name: "e1.p2.AAAA" })] as never }, { e2eeGeneration: 2 } as never)
    })
    await instance.sync()
    expect(device.state.key).toBeNull()
    expect(await shownNames(key)).toEqual({ [ITEM]: "牛乳" })
  })
})

describe("移行", () => {
  it("平文の商品が暗号化し直される。途中で閉じても、次の同期で続きから移行する", async () => {
    const rows: ServerRow[] = Array.from({ length: 3 }, (_, i) => ({
      table: "items" as const, id: uuid(10 + i), updatedAt: TIME, values: { name: `商品${i}`, memo: "" },
    }))
    const { server, device, instance } = await setup(rows)
    server.api.pendingRows.mockImplementationOnce(async () => ({ rows: [{ ...rows[0], values: { ...rows[0].values } }] }))
    server.api.reencrypt.mockImplementationOnce(async (input) => {
      Object.assign(rows[0].values, input.rows[0].values)
      // 送った直後に鍵が閉じた
      const key = device.state.key
      device.state.key = null
      setTimeout(() => (device.state.key = key), 0)
      return { updated: 1, skipped: 0 }
    })
    await instance.sync()
    expect(server.state.keySet!.migratedAt).toBeNull()
    expect(rows[1].values.name).toBe("商品1")

    await new Promise((resolve) => setTimeout(resolve, 5))
    await instance.sync()
    expect(server.state.keySet!.migratedAt).not.toBeNull()
    for (const [i, row] of rows.entries()) {
      expect(await openRecord(device.state.key!, "items", row.id, row.values, true)).toEqual({ name: `商品${i}`, memo: "" })
    }
  })
})
