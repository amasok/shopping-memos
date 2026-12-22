// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ShoppingMemosDB, type SyncQueueItem } from "@/lib/db"
import { queryItems } from "@/hooks/data/catalogQueries"
import { updateItem } from "@/infrastructure/local/catalogRepository"
import { createClock } from "@/infrastructure/local/clock"
import { addItemToList, createList, finishShopping } from "@/infrastructure/local/shoppingRepository"
import type { LocalStore } from "@/infrastructure/local/repository"
import { createE2eeSession } from "@/modules/e2ee/application/client/e2eeSession"
import { createFakeKeys, createFakeServer } from "@/modules/e2ee/application/client/__tests__/fakeE2eeServer"
import { openRecord, sealRecord, UNREADABLE_TEXT } from "@/modules/e2ee/application/client/recordCipher"
import { generateDataKey, importAesKey } from "@/modules/e2ee/domain/crypto"
import type { SyncPullOutput, SyncPushInput, SyncPushOutput } from "@/shared/schemas/sync"
import { SyncEngine } from "../SyncEngine"

/** 平文の漏れ・読めない値の書き戻しを狙う（#299 の 3.3） */
const USER = "11111111-1111-4111-8111-111111111111"
const GROUP = "22222222-2222-4222-8222-222222222222"
const TIME = "2026-12-22T10:00:00.000Z"
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const ITEM = uuid(1)

let database: ShoppingMemosDB
let engines: SyncEngine[] = []

const queueOp = (n: number, over: Partial<SyncQueueItem> = {}): SyncQueueItem =>
  ({
    id: uuid(1000 + n), seq: n, entity: "item", entityId: uuid(n), type: "create", patch: { name: `秘密${n}`, quantity: 1, tagIds: [] },
    clientTime: TIME, status: "pending", retryCount: 0, createdAt: new Date(TIME), ...over,
  }) as SyncQueueItem
const itemRow = (over: Record<string, unknown> = {}) => ({
  id: ITEM, name: "牛乳", quantity: 1, memo: null, tagIds: [], groupId: null, createdAt: TIME, updatedAt: TIME, deletedAt: null, purchasedAt: null, ...over,
})
const page = (changes: Partial<SyncPullOutput["changes"]> = {}): SyncPullOutput =>
  ({
    changes: { tags: [], items: [], lists: [], listItems: [], ...changes },
    nextCursor: "c1", hasMore: false, serverTime: TIME, memberships: { groupIds: [GROUP] },
  }) as SyncPullOutput
const applyAll = async (input: SyncPushInput): Promise<SyncPushOutput> => ({
  serverTime: TIME,
  results: input.operations.map((o) => ({ opId: o.opId, status: "applied" as const })),
})

async function setup() {
  const server = createFakeServer()
  const device = await createFakeKeys()
  const session = createE2eeSession({ userId: USER, api: server.api, keys: device.keys })
  const push = vi.fn(applyAll)
  const pull = vi.fn(async () => page())
  const instance = new SyncEngine({
    db: database, transport: { push, pull }, e2ee: session, lockName: "e2ee-attack", locks: null, setTimer: () => 0, clearTimer: () => {},
  })
  engines.push(instance)
  const store: LocalStore = {
    db: database, clock: createClock(0, () => Date.parse(TIME)), queue: true, sealingKey: session.sealingKey, openKey: session.currentKey,
  }
  return { server, device, session, push, pull, instance, store }
}
const wireOf = (push: { mock: { calls: Array<[SyncPushInput]> } }) => JSON.stringify(push.mock.calls)
const sentOps = (push: { mock: { calls: Array<[SyncPushInput]> } }) =>
  push.mock.calls.flatMap(([input]) => input.operations as Array<{ entityId: string; patch?: Record<string, unknown> }>)

beforeEach(() => {
  database = new ShoppingMemosDB(`engine-e2ee-attack-${crypto.randomUUID()}`)
  engines = []
})
afterEach(async () => {
  for (const engine of engines) await engine.stop()
  vi.restoreAllMocks()
  await database.delete()
})

describe("平文を送らない", () => {
  it("書き換えの後・取り出しの前に別のタブが平文を積んでも、書き換えからやり直す", async () => {
    const { push, instance } = await setup()
    await database.syncQueue.add(queueOp(1))
    const real = database.transaction.bind(database) as (...args: unknown[]) => unknown
    let injected = false
    vi.spyOn(database, "transaction").mockImplementation(((...args: unknown[]) => {
      // push の取り出しのトランザクション（5 テーブル）の直前
      if (!injected && Array.isArray(args[1]) && args[1].length === 5) {
        injected = true
        return database.syncQueue.add(queueOp(2)).then(() => real(...args))
      }
      return real(...args)
    }) as never)
    await instance.sync()
    expect(injected).toBe(true)
    expect(sentOps(push)).toHaveLength(2)
    expect(wireOf(push)).not.toContain("秘密")
  })

  it("暗号化している間に値が書き換わったら、古い値で上書きせず、新しい値を暗号化して送る", async () => {
    const { device, push, instance } = await setup()
    await database.syncQueue.add(queueOp(1))
    const real = crypto.subtle.encrypt.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, "encrypt").mockImplementationOnce(async (...args) => {
      await database.syncQueue.update(uuid(1001), { patch: { name: "書き換え後", quantity: 2, tagIds: [] } })
      return real(...args)
    })
    await instance.sync()
    const [op] = sentOps(push)
    expect(op.patch!.quantity).toBe(2)
    expect(await openRecord(device.state.key!, "items", uuid(1), op.patch!, true)).toMatchObject({ name: "書き換え後" })
  })

  it("通信に失敗して送り直す操作も、e1 のまま送る", async () => {
    const { push, instance } = await setup()
    await database.syncQueue.add(queueOp(1))
    push.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    await instance.sync()
    await instance.sync()
    expect(push).toHaveBeenCalledTimes(2)
    expect(wireOf(push)).not.toContain("秘密")
  })

  it("端末から消えた行への、印のない古い操作は、個人とみなして暗号化する", async () => {
    const { push, instance } = await setup()
    await database.syncQueue.bulkAdd([
      queueOp(1, { type: "update", patch: { name: "秘密の商品" } }),
      queueOp(2, { entity: "listItem", type: "update", patch: { memo: "秘密のメモ" } }),
      queueOp(3, { entity: "list", type: "finishShopping", patch: { location: "秘密の店", itemIds: [], checkedEntryIds: [] } }),
    ])
    await instance.sync()
    expect(sentOps(push)).toHaveLength(3)
    expect(wireOf(push)).not.toContain("秘密")
  })

  it("鍵の世代の確かめが通信で失敗したら、何も送らない", async () => {
    const { server, push, pull, instance } = await setup()
    server.api.getKeySet.mockRejectedValue(new TypeError("Failed to fetch"))
    await database.syncQueue.add(queueOp(1))
    await instance.sync()
    expect(push).not.toHaveBeenCalled()
    expect(pull).not.toHaveBeenCalled()
  })
})

describe("読めない値", () => {
  async function pullUnreadable() {
    const context = await setup()
    const other = { version: 1, key: await importAesKey(generateDataKey()) }
    const bad = await sealRecord(other, "items", ITEM, itemRow({ memo: "メモ" }))
    context.pull.mockResolvedValue(page({ items: [bad] as never }))
    await context.instance.sync()
    context.pull.mockResolvedValue(page())
    expect(await queryItems(context.store, { groupId: undefined })).toMatchObject([{ id: ITEM, name: UNREADABLE_TEXT, memo: UNREADABLE_TEXT }])
    return context
  }

  it("読めない商品の数量だけを変えても、名前やメモは送らない", async () => {
    const { push, instance, store } = await pullUnreadable()
    await updateItem(store, { id: ITEM, quantity: 3 })
    await instance.sync()
    const [op] = sentOps(push)
    expect(op.patch).toEqual({ quantity: 3 })
    expect(wireOf(push)).not.toContain(UNREADABLE_TEXT)
  })

  it("読めない商品はリストに写せず、読めないリスト名は購入場所にしない（どちらも送らない）", async () => {
    const { device, push, instance, store } = await pullUnreadable()
    const list = await createList(store, { name: "週末" })
    await expect(addItemToList(store, { listId: list.id, itemId: ITEM })).rejects.toThrow("読めない値")
    await database.listItems.add({
      id: uuid(9), listId: list.id, name: "卵", quantity: 1, tagIds: [], checked: true, createdAt: new Date(TIME),
    } as never)
    await finishShopping(store, list.id, UNREADABLE_TEXT)
    await instance.sync()
    const finish = sentOps(push).find((op) => op.patch && "itemIds" in op.patch)!
    expect(finish.patch).not.toHaveProperty("location")
    for (const op of sentOps(push)) {
      const opened = op.patch ? await openRecord(device.state.key!, "shopping_lists", op.entityId, op.patch, true) : {}
      expect(JSON.stringify(opened)).not.toContain(UNREADABLE_TEXT)
    }
  })

  it("グループの行の e1 は解けなくても、平文の行は移行済みでも受け入れる", async () => {
    const { server, pull, instance } = await setup()
    server.state.keySet!.encryptionStartedAt = new Date()
    server.state.keySet!.migratedAt = new Date()
    pull.mockResolvedValue(
      page({
        lists: [{ id: uuid(20), name: "みんな", groupId: GROUP, status: "in_progress", createdAt: TIME, updatedAt: TIME, deletedAt: null }] as never,
        // 自分の groupId がなくても、親のリストがグループなら平文
        listItems: [{ id: uuid(21), listId: uuid(20), name: "パン", quantity: 1, memo: null, tagIds: [], groupId: null, checked: false, createdAt: TIME, updatedAt: TIME, deletedAt: null }] as never,
      })
    )
    await instance.sync()
    expect((await database.lists.get(uuid(20)))?.name).toBe("みんな")
    expect((await database.listItems.get(uuid(21)))?.name).toBe("パン")
  })
})
