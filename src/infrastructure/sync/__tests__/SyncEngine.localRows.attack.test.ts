// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { queryItems } from "@/hooks/data/catalogQueries"
import { deleteItem, updateItem } from "@/infrastructure/local/catalogRepository"
import { createClock } from "@/infrastructure/local/clock"
import type { LocalStore } from "@/infrastructure/local/repository"
import { ShoppingMemosDB, type SyncQueueItem } from "@/lib/db"
import { getMeta, setMeta } from "@/lib/db/meta"
import { createFakeKeys, createFakeServer } from "@/modules/e2ee/application/client/__tests__/fakeE2eeServer"
import { createE2eeSession } from "@/modules/e2ee/application/client/e2eeSession"
import { openRecord, sealRecord } from "@/modules/e2ee/application/client/recordCipher"
import type { ValueKey } from "@/modules/e2ee/domain/crypto"
import type { SyncPullInput, SyncPullOutput, SyncPushInput, SyncPushOutput } from "@/shared/schemas/sync"
import { sealLocalRows } from "../personalValues"
import { SyncEngine } from "../SyncEngine"

/** 端末の行の書き換えと、鍵が閉じている間の同期を、壊しにいく（#299 の段階 4） */
const USER = "11111111-1111-4111-8111-111111111111"
const GROUP = "22222222-2222-4222-8222-222222222222"
const TIME = "2026-12-22T10:00:00.000Z"
const at = new Date(TIME)
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const ITEM = uuid(1)

let db: ShoppingMemosDB
let engines: SyncEngine[] = []

const localItem = (id: string, name: string, over = {}) => ({
  id, name, quantity: 1, tagIds: [] as string[], createdAt: at, updatedAt: at, ...over,
})
const serverItem = (over: Record<string, unknown> = {}) => ({
  id: ITEM, name: "牛乳", quantity: 1, memo: null, tagIds: [], groupId: null, createdAt: TIME, updatedAt: TIME, deletedAt: null, purchasedAt: null, ...over,
})
const page = (changes: Record<string, unknown[]> = {}, over: Partial<SyncPullOutput> = {}): SyncPullOutput =>
  ({
    changes: { tags: [], items: [], lists: [], listItems: [], ...changes },
    nextCursor: "c1", hasMore: false, serverTime: TIME, memberships: { groupIds: [GROUP] }, ...over,
  }) as SyncPullOutput
const applyAll = async (input: SyncPushInput): Promise<SyncPushOutput> => ({
  serverTime: TIME,
  results: input.operations.map((o) => ({ opId: o.opId, status: "applied" as const })),
})

async function setup() {
  const server = createFakeServer()
  server.state.keySet!.generation = 1
  const device = await createFakeKeys(1)
  device.state.started = true
  const session = createE2eeSession({ userId: USER, api: server.api, keys: device.keys })
  await session.load()
  const push = vi.fn(applyAll)
  const pull = vi.fn(async (input: SyncPullInput) => (void input, page()))
  const engine = new SyncEngine({
    db, transport: { push, pull }, e2ee: session, lockName: "attack", locks: null, setTimer: () => 0, clearTimer: () => {},
  })
  engines.push(engine)
  const store: LocalStore = {
    db, clock: createClock(0, () => at.getTime()), queue: true, sealingKey: session.sealingKey, openKey: session.currentKey,
  }
  const key = device.state.key!
  const close = () => void (device.state.key = null)
  const open = () => void (device.state.key = key)
  return { server, session, push, pull, engine, store, key, close, open }
}
const rawRows = async () =>
  JSON.stringify(await Promise.all([db.tags, db.items, db.lists, db.listItems].map((table) => table.toArray())))
const shownNames = async (key: ValueKey) =>
  Object.fromEntries(
    (await queryItems({ db, queue: true, openKey: () => key }, { groupId: undefined })).map((item) => [item.id, item.name])
  )
const pulledCursors = (pull: { mock: { calls: Array<[SyncPullInput]> } }) => pull.mock.calls.map(([input]) => input.cursor)

beforeEach(() => {
  db = new ShoppingMemosDB(`local-rows-attack-${crypto.randomUUID()}`)
  engines = []
})
afterEach(async () => {
  for (const engine of engines) await engine.stop()
  vi.restoreAllMocks()
  await db.delete()
})

describe("端末の行の書き換えと、画面の書き込みの重なり", () => {
  it("書き換えの 2 回目の区切りの途中で、リポジトリから編集・削除しても、値を失わず、消した行は戻らない", async () => {
    await db.items.bulkAdd(Array.from({ length: 450 }, (_, i) => localItem(uuid(100 + i), `商品${i}`)))
    const { key, store } = await setup()
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle)
    let count = 0
    let writes: Promise<unknown> | null = null
    vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (...args) => {
      if (++count === 250) {
        writes = Promise.all([
          updateItem(store, { id: uuid(100 + 300), name: "編集した名前", memo: "編集したメモ" }),
          deleteItem(store, uuid(100 + 301)),
          updateItem(store, { id: uuid(100 + 10), name: "済みの行の編集" }),
        ])
      }
      return encrypt(...args)
    })
    await sealLocalRows(db, key)
    await writes
    await sealLocalRows(db, key)

    const names = await shownNames(key)
    expect(names[uuid(400)]).toBe("編集した名前")
    expect(names[uuid(110)]).toBe("済みの行の編集")
    expect(names[uuid(401)]).toBeUndefined()
    expect(Object.keys(names)).toHaveLength(449)
    expect(await db.items.filter((item) => !item.name.startsWith("e1.")).count()).toBe(0)
  })

  it("名前は e1 でメモだけ平文の行は、メモだけを暗号化し、名前を二重に暗号化しない", async () => {
    const { key } = await setup()
    const { name } = await sealRecord(key, "items", ITEM, { name: "牛乳" })
    await db.items.add(localItem(ITEM, name, { memo: "低脂肪" }))
    await sealLocalRows(db, key)
    const row = (await db.items.get(ITEM))!
    expect(row.name).toBe(name)
    expect(await openRecord(key, "items", ITEM, { name: row.name, memo: row.memo }, true)).toEqual({ name: "牛乳", memo: "低脂肪" })
  })
})

describe("鍵が閉じている間の pull の途中の失敗", () => {
  it("2 ページ目が失敗しても印は残り、開くと最初から取り直して全部そろう", async () => {
    const { engine, pull, key, close, open } = await setup()
    close()
    pull.mockResolvedValueOnce(page({ items: [serverItem()] }, { nextCursor: "p1", hasMore: true }))
    pull.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    await engine.sync()
    expect(await getMeta(db, "heldPlaintext")).toBe(true)
    expect(await getMeta(db, "cursor")).toBe("p1")

    open()
    pull.mockClear()
    pull.mockResolvedValueOnce(page({ items: [serverItem()] }, { nextCursor: "p1", hasMore: true }))
    pull.mockResolvedValueOnce(page({ items: [serverItem({ id: uuid(2), name: "卵" })] }))
    await engine.sync()
    expect(pulledCursors(pull)).toEqual([undefined, "p1"])
    expect(await shownNames(key)).toEqual({ [ITEM]: "牛乳", [uuid(2)]: "卵" })
    expect(await rawRows()).not.toContain("牛乳")
  })

  it("閉じたまま始まった pull の途中で鍵が開いても、平文を入れず、次の 1 回で取り直す", async () => {
    const { engine, pull, key, close, open } = await setup()
    close()
    pull.mockImplementationOnce(async () => {
      open()
      return page({ items: [serverItem()] })
    })
    await engine.sync()
    expect(await db.items.count()).toBe(0)
    expect(await getMeta(db, "heldPlaintext")).toBe(true)

    pull.mockResolvedValueOnce(page({ items: [serverItem()] }))
    await engine.sync()
    await engine.sync()
    expect(pulledCursors(pull)).toEqual([undefined, undefined, "c1"])
    expect(await shownNames(key)).toEqual({ [ITEM]: "牛乳" })
  })

  it("未送信の削除がある行は、取り直しで戻らない", async () => {
    const { engine, push, pull, store, key, close, open } = await setup()
    close()
    pull.mockResolvedValue(page({ items: [serverItem()] }))
    await engine.sync()
    open()
    await db.items.add(localItem(ITEM, (await sealRecord(key, "items", ITEM, { name: "牛乳" })).name))
    await deleteItem(store, ITEM)
    push.mockRejectedValue(new TypeError("Failed to fetch"))
    push.mockImplementationOnce(async () => ({ serverTime: TIME, results: [] }))
    // push が通らないまま pull だけができた状態を作る
    pull.mockClear()
    await engine.sync()
    expect(pull).not.toHaveBeenCalled()
    expect(await db.items.count()).toBe(0)
    expect(await getMeta(db, "heldPlaintext")).toBe(true)

    push.mockImplementation(applyAll)
    pull.mockResolvedValue(page({ items: [serverItem({ deletedAt: TIME })] }))
    await engine.sync()
    expect(await db.items.count()).toBe(0)
    expect(await db.syncQueue.count()).toBe(0)
  })
})

describe("鍵が閉じている間の push", () => {
  it("サーバーの世代が進んでいたら、端末の行を書き換えず、積んだ値は平文にならない", async () => {
    const { engine, push, pull, key, close } = await setup()
    const sealed = await sealRecord(key, "items", ITEM, { name: "豆乳" })
    await db.items.add(localItem(ITEM, sealed.name))
    await db.syncQueue.add({
      id: uuid(1000), seq: 1, entity: "item", entityId: ITEM, type: "update", patch: sealed,
      clientTime: TIME, status: "pending", retryCount: 0, createdAt: at,
    } as SyncQueueItem)
    await setMeta(db, "cursor", "c0")
    close()
    push.mockImplementationOnce(async (input) => ({
      serverTime: TIME,
      e2eeGeneration: 2,
      results: input.operations.map((o) => ({ opId: o.opId, status: "conflict" as const, serverRow: serverItem() })),
    }) as unknown as SyncPushOutput)
    await engine.sync()
    expect((await db.items.get(ITEM))?.name).toBe(sealed.name)
    expect(await getMeta(db, "cursor")).toBeUndefined()
    expect(pull).not.toHaveBeenCalled()
  })

  it("グループの平文の操作は、閉じていても平文のまま送り、個人の e1 は二重に暗号化しない", async () => {
    const { engine, push, key, close } = await setup()
    const sealed = await sealRecord(key, "items", ITEM, { name: "豆乳" })
    const op = (n: number, entityId: string, patch: Record<string, unknown>, over = {}) =>
      ({
        id: uuid(1000 + n), seq: n, entity: "item", entityId, type: "update", patch,
        clientTime: TIME, status: "pending", retryCount: 0, createdAt: at, ...over,
      }) as SyncQueueItem
    await db.syncQueue.bulkAdd([op(1, ITEM, sealed), op(2, uuid(2), { name: "みんなの卵" }, { groupScoped: true })])
    close()
    await engine.sync()
    expect(push.mock.calls[0][0].operations.map((o) => (o as { patch: unknown }).patch)).toEqual([sealed, { name: "みんなの卵" }])
  })
})
