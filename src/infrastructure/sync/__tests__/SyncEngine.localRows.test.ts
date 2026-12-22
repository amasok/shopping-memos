// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { queryItems } from "@/hooks/data/catalogQueries"
import { queryListItems, queryLists } from "@/hooks/data/shoppingQueries"
import { createItem, updateItem } from "@/infrastructure/local/catalogRepository"
import { createClock } from "@/infrastructure/local/clock"
import type { LocalStore } from "@/infrastructure/local/repository"
import { ShoppingMemosDB, type SyncQueueItem } from "@/lib/db"
import { getMeta, setMeta } from "@/lib/db/meta"
import { createFakeKeys, createFakeServer } from "@/modules/e2ee/application/client/__tests__/fakeE2eeServer"
import { createE2eeSession, KeyClosedError } from "@/modules/e2ee/application/client/e2eeSession"
import { openRecord, sealRecord, UNREADABLE_TEXT } from "@/modules/e2ee/application/client/recordCipher"
import type { ValueKey } from "@/modules/e2ee/domain/crypto"
import type { SyncPullInput, SyncPullOutput, SyncPushInput, SyncPushOutput } from "@/shared/schemas/sync"
import { newValueKey } from "@/test/valueKey"
import { sealLocalRows } from "../personalValues"
import { SyncEngine } from "../SyncEngine"

/** 端末の DB の値の暗号化と、鍵が閉じている間の同期（#299 の段階 4） */
const USER = "11111111-1111-4111-8111-111111111111"
const GROUP = "22222222-2222-4222-8222-222222222222"
const TIME = "2026-12-22T10:00:00.000Z"
const at = new Date(TIME)
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const [ITEM, LIST, ENTRY, TAG] = [uuid(1), uuid(2), uuid(3), uuid(4)]

let db: ShoppingMemosDB
let engines: SyncEngine[] = []

const localItem = (id: string, name: string, over = {}) => ({
  id, name, quantity: 1, tagIds: [] as string[], createdAt: at, updatedAt: at, ...over,
})
const serverItem = (over: Record<string, unknown> = {}) => ({
  id: ITEM, name: "牛乳", quantity: 1, memo: null, tagIds: [], groupId: null, createdAt: TIME, updatedAt: TIME, deletedAt: null, purchasedAt: null, ...over,
})
const serverList = (over: Record<string, unknown> = {}) => ({
  id: LIST, name: "週末", status: "in_progress", groupId: null, createdAt: TIME, updatedAt: TIME, deletedAt: null, ...over,
})
const serverEntry = (over: Record<string, unknown> = {}) => ({
  id: ENTRY, listId: LIST, name: "卵", quantity: 1, memo: null, tagIds: [], groupId: null, checked: false, createdAt: TIME, updatedAt: TIME, deletedAt: null, ...over,
})
const queueOp = (n: number, over: Partial<SyncQueueItem> = {}): SyncQueueItem =>
  ({
    id: uuid(1000 + n), seq: n, entity: "item", entityId: uuid(n), type: "create", patch: { name: `秘密${n}`, quantity: 1, tagIds: [] },
    clientTime: TIME, status: "pending", retryCount: 0, createdAt: at, ...over,
  }) as SyncQueueItem
const page = (changes: Record<string, unknown[]> = {}, over: Partial<SyncPullOutput> = {}): SyncPullOutput =>
  ({
    changes: { tags: [], items: [], lists: [], listItems: [], ...changes },
    nextCursor: "c1", hasMore: false, serverTime: TIME, memberships: { groupIds: [GROUP] }, ...over,
  }) as SyncPullOutput
const applyAll = async (input: SyncPushInput): Promise<SyncPushOutput> => ({
  serverTime: TIME,
  results: input.operations.map((o) => ({ opId: o.opId, status: "applied" as const })),
})

/** 暗号化を始めた利用者の端末。閉じるときは device.state.key を null にする */
async function setup({ generation = 1 } = {}) {
  const server = createFakeServer()
  server.state.keySet!.generation = generation
  const device = await createFakeKeys(generation)
  device.state.started = true
  const session = createE2eeSession({ userId: USER, api: server.api, keys: device.keys })
  await session.load()
  const push = vi.fn(applyAll)
  const pull = vi.fn(async (input: SyncPullInput) => (void input, page()))
  const engine = new SyncEngine({
    db, transport: { push, pull }, e2ee: session, lockName: "local", locks: null, setTimer: () => 0, clearTimer: () => {},
  })
  engines.push(engine)
  const store: LocalStore = {
    db, clock: createClock(0, () => at.getTime()), queue: true, sealingKey: session.sealingKey, openKey: session.currentKey,
  }
  const key = device.state.key!
  const close = () => void (device.state.key = null)
  const open = () => void (device.state.key = key)
  return { server, device, session, push, pull, engine, store, key, close, open }
}
const rawRows = async () =>
  JSON.stringify(await Promise.all([db.tags, db.items, db.lists, db.listItems].map((table) => table.toArray())))
const reader = (key: ValueKey) => ({ db, queue: true, openKey: () => key })
const shownNames = async (key: ValueKey) =>
  Object.fromEntries((await queryItems(reader(key), { groupId: undefined })).map((item) => [item.id, item.name]))
const sentOps = (push: { mock: { calls: Array<[SyncPushInput]> } }) =>
  push.mock.calls.flatMap(([input]) => input.operations as Array<{ entityId: string; patch?: Record<string, unknown> }>)

beforeEach(() => {
  db = new ShoppingMemosDB(`local-rows-${crypto.randomUUID()}`)
  engines = []
})
afterEach(async () => {
  for (const engine of engines) await engine.stop()
  vi.restoreAllMocks()
  await db.delete()
})

/** 段階 3 の端末の DB（平文） */
async function seedPlaintext() {
  await db.tags.add({ id: TAG, name: "食品", createdAt: at, updatedAt: at })
  await db.items.bulkAdd([
    localItem(ITEM, "牛乳", { memo: "低脂肪", tagIds: [TAG] }),
    localItem(uuid(5), "みんなの卵", { groupId: GROUP }),
    localItem(uuid(6), UNREADABLE_TEXT),
  ])
  await db.lists.bulkAdd([
    { id: LIST, name: "週末", status: "in_progress", location: "駅前", createdAt: at, updatedAt: at },
    { id: uuid(7), name: "家族", status: "in_progress", groupId: GROUP, createdAt: at, updatedAt: at },
  ])
  await db.listItems.bulkAdd([
    { ...localItem(ENTRY, "パン"), listId: LIST, checked: false },
    // 自分の groupId がなくても、親のリストがグループならグループの商品
    { ...localItem(uuid(8), "肉"), listId: uuid(7), checked: false },
  ])
}

describe("段階 3 の端末の DB の書き換え", () => {
  it("同期の最初に個人の行の平文を e1 にし、画面の名前・日時・グループの行・読めない値は変えず、サーバーには送らない", async () => {
    await seedPlaintext()
    const { engine, push, key } = await setup()
    await engine.sync()
    const rows = await rawRows()
    for (const plain of ["食品", "牛乳", "低脂肪", "週末", "駅前", "パン"]) expect(rows).not.toContain(plain)
    for (const kept of ["みんなの卵", "家族", "肉", UNREADABLE_TEXT]) expect(rows).toContain(kept)
    expect(await shownNames(key)).toEqual({ [ITEM]: "牛乳", [uuid(6)]: UNREADABLE_TEXT })
    expect((await queryListItems(reader(key), [LIST, uuid(7)])).map((entry) => entry.name).sort()).toEqual(["パン", "肉"].sort())
    expect((await db.items.get(ITEM))?.updatedAt).toEqual(at)
    expect(push).not.toHaveBeenCalled()

    // もう一度流しても、二重に暗号化しない
    await engine.sync()
    expect(await rawRows()).toBe(rows)
  })

  it("途中で止まっても値を失わず、次の同期で残りから続く", async () => {
    await db.items.bulkAdd(Array.from({ length: 450 }, (_, i) => localItem(uuid(100 + i), `商品${i}`)))
    const { engine, key } = await setup()
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle)
    let count = 0
    const spy = vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (...args) => {
      if (++count > 300) throw new Error("閉じた")
      return encrypt(...args)
    })
    await expect(sealLocalRows(db, key)).rejects.toThrow("閉じた")
    spy.mockRestore()
    expect(await db.items.filter((item) => item.name.startsWith("e1.")).count()).toBe(200)

    await engine.sync()
    expect(await db.items.filter((item) => !item.name.startsWith("e1.")).count()).toBe(0)
    const names = await shownNames(key)
    expect(Array.from({ length: 450 }, (_, i) => names[uuid(100 + i)])).toEqual(Array.from({ length: 450 }, (_, i) => `商品${i}`))
  })

  it("2 つのタブが同時に書き換えても、二重に暗号化せず、値は 1 つに決まる", async () => {
    await seedPlaintext()
    const { key } = await setup()
    await Promise.all([sealLocalRows(db, key), sealLocalRows(db, key)])
    expect(await shownNames(key)).toMatchObject({ [ITEM]: "牛乳" })
    expect(await rawRows()).not.toContain("牛乳")
  })

  it("暗号化している間に編集・削除・グループへの移動があった行は、古い値で上書きしない", async () => {
    await db.items.bulkAdd([localItem(uuid(11), "前の名前"), localItem(uuid(12), "消す"), localItem(uuid(13), "移す")])
    const { key } = await setup()
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, "encrypt").mockImplementationOnce(async (...args) => {
      await db.items.update(uuid(11), { name: "後の名前" })
      await db.items.delete(uuid(12))
      await db.items.update(uuid(13), { groupId: GROUP })
      return encrypt(...args)
    })
    await sealLocalRows(db, key)
    expect(await shownNames(key)).toEqual({ [uuid(11)]: "後の名前" })
    expect(await db.items.get(uuid(12))).toBeUndefined()
    expect((await db.items.get(uuid(13)))?.name).toBe("移す")
    expect(await rawRows()).not.toContain("後の名前")
  })

  it("作り直しの後の世代に替わっていたら、前の世代の鍵では書き換えない", async () => {
    await db.items.add(localItem(ITEM, "牛乳"))
    await setMeta(db, "dataGeneration", 2)
    await sealLocalRows(db, await newValueKey(1))
    expect((await db.items.get(ITEM))?.name).toBe("牛乳")
  })

  it("暗号化した値が解けなければ、元の値を残して止まる", async () => {
    await db.items.add(localItem(ITEM, "牛乳"))
    const key = await newValueKey(1)
    vi.spyOn(crypto.subtle, "encrypt").mockResolvedValue(new Uint8Array(64).buffer)
    await expect(sealLocalRows(db, key)).rejects.toThrow()
    expect((await db.items.get(ITEM))?.name).toBe("牛乳")
  })

  it("絵文字の途中で切れた名前があっても、止まらずに全部を書き換える", async () => {
    await db.items.bulkAdd([localItem(ITEM, "牛乳\ud83e"), localItem(uuid(5), "卵")])
    const { engine, key } = await setup()
    await engine.sync()
    expect(await shownNames(key)).toEqual({ [ITEM]: "牛乳\ufffd", [uuid(5)]: "卵" })
    expect(await rawRows()).not.toContain("卵")
  })

  it("端末の行を書き換えられなくても、送り、受け取り、オフラインとは数えない", async () => {
    await db.items.add(localItem(ITEM, "牛乳"))
    const { engine, push, pull, key } = await setup()
    await db.syncQueue.add(queueOp(5, { patch: await sealRecord(key, "items", uuid(5), { name: "卵" }) }))
    pull.mockResolvedValue(page({ items: [await sealRecord(key, "items", uuid(6), serverItem({ id: uuid(6), name: "米" }))] }))
    vi.spyOn(crypto.subtle, "encrypt").mockRejectedValue(new DOMException("failed", "OperationError"))
    await engine.sync()
    expect(sentOps(push)).toHaveLength(1)
    expect(await db.items.get(uuid(6))).toBeDefined()
    expect(engine.getState().isOnline).toBe(true)
    expect((await db.items.get(ITEM))?.name).toBe("牛乳")
    vi.restoreAllMocks()
    await engine.sync()
    expect(await shownNames(key)).toMatchObject({ [ITEM]: "牛乳" })
    expect(await rawRows()).not.toContain("牛乳")
  })

  it("未送信の操作（平文と e1）がある端末でも、端末の行とキューの両方が e1 になって届く", async () => {
    await db.items.add(localItem(ITEM, "牛乳"))
    const { engine, push, key } = await setup()
    await db.syncQueue.bulkAdd([
      queueOp(1, { entityId: ITEM }),
      queueOp(2, { entityId: ITEM, type: "update", patch: await sealRecord(key, "items", ITEM, { memo: "低脂肪" }) }),
    ])
    await engine.sync()
    expect(sentOps(push)).toHaveLength(2)
    expect(JSON.stringify(push.mock.calls)).not.toContain("秘密")
    expect(await openRecord(key, "items", ITEM, sentOps(push)[1].patch!, true)).toEqual({ memo: "低脂肪" })
    expect(await rawRows()).not.toContain("牛乳")
    expect(await db.syncQueue.count()).toBe(0)
  })

  it("サーバーが新しい開始を止めている間は、端末の DB も平文のまま", async () => {
    await db.items.add(localItem(ITEM, "牛乳"))
    const { engine, server } = await setup()
    server.state.canStart = false
    // 端末もまだ始めたと知らない
    const fresh = createE2eeSession({ userId: USER, api: server.api, keys: (await createFakeKeys()).keys })
    await engine.stop()
    const plain = new SyncEngine({
      db, transport: { push: vi.fn(applyAll), pull: async () => page({ items: [serverItem({ id: uuid(9), name: "卵" })] }) },
      e2ee: fresh, lockName: "plain", locks: null, setTimer: () => 0, clearTimer: () => {},
    })
    engines.push(plain)
    await plain.sync()
    expect((await db.items.toArray()).map((item) => item.name).sort()).toEqual(["卵", "牛乳"].sort())
  })
})

describe("鍵が閉じている間の同期", () => {
  it("pull の e1 は入り、鍵を開くと読める。鍵の組はサーバーに聞かない", async () => {
    const { engine, server, pull, key, close } = await setup()
    close()
    pull.mockResolvedValue(page({ items: [await sealRecord(key, "items", ITEM, serverItem())] }))
    await engine.sync()
    expect((await db.items.get(ITEM))?.name).toMatch(/^e1\.p1\./)
    expect(await getMeta(db, "heldPlaintext")).toBeUndefined()
    expect(server.api.getKeySet).not.toHaveBeenCalled()
    await expect(queryItems({ db, queue: true, openKey: () => null }, { groupId: undefined })).rejects.toThrow(KeyClosedError)
    expect(await shownNames(key)).toEqual({ [ITEM]: "牛乳" })
  })

  it("e1 とグループの操作は送り、平文の操作からは順を保って鍵が開くまで待つ", async () => {
    const { engine, push, key, close, open } = await setup()
    close()
    await db.syncQueue.bulkAdd([
      queueOp(1, { patch: await sealRecord(key, "items", uuid(1), { name: "牛乳" }) }),
      queueOp(2, { patch: { name: "みんなの卵", groupId: GROUP }, groupScoped: true }),
      queueOp(3),
      queueOp(4, { type: "update", patch: { quantity: 3 } }),
    ])
    await engine.sync()
    expect(sentOps(push).map((op) => op.entityId)).toEqual([uuid(1), uuid(2)])
    expect((await db.syncQueue.toArray()).map((op) => op.status)).toEqual(["pending", "pending"])

    open()
    await engine.sync()
    expect(sentOps(push).map((op) => op.entityId)).toEqual([uuid(1), uuid(2), uuid(3), uuid(4)])
    expect(JSON.stringify(push.mock.calls)).not.toContain("秘密")
  })

  it("itemIds を名前の照合で補う古い完了は待ち、鍵が開くと e1 の名前を解いて補う", async () => {
    const { engine, push, key, close, open } = await setup()
    const entry = await sealRecord(key, "list_items", ENTRY, { name: "牛乳" })
    const item = await sealRecord(key, "items", ITEM, { name: "牛乳" })
    await db.lists.add({ id: LIST, name: UNREADABLE_TEXT, status: "completed", purchasedAt: at, createdAt: at })
    await db.listItems.add({ ...localItem(ENTRY, entry.name), listId: LIST, checked: true })
    await db.items.add(localItem(ITEM, item.name, { purchasedAt: at }))
    await db.syncQueue.add(queueOp(1, { entity: "list", entityId: LIST, type: "finishShopping", patch: {} }))
    close()
    await engine.sync()
    expect(push).not.toHaveBeenCalled()
    open()
    await engine.sync()
    expect(sentOps(push)[0].patch).toEqual({ itemIds: [ITEM], checkedEntryIds: [ENTRY] })
  })

  it("応答の世代が違えば、受けた行もカーソルも入れない", async () => {
    const { engine, pull, close } = await setup()
    close()
    pull.mockResolvedValue(page({ items: [serverItem({ groupId: GROUP })] }, { e2eeGeneration: 2 } as never))
    await engine.sync()
    expect(await db.items.count()).toBe(0)
    expect(await getMeta(db, "cursor")).toBeUndefined()
  })
})

describe("鍵が閉じている間に届いた個人の行の平文", () => {
  it("入れずに印を付け、鍵が開いた最初の同期で最初から取り直す。取り直しは 1 回だけ", async () => {
    const { engine, pull, key, close, open } = await setup()
    await setMeta(db, "cursor", "c0")
    close()
    pull.mockResolvedValue(page({ items: [serverItem(), serverItem({ id: uuid(5), name: "卵", groupId: GROUP })] }))
    await engine.sync()
    expect((await db.items.toArray()).map((item) => item.name)).toEqual(["卵"])
    expect(await getMeta(db, "heldPlaintext")).toBe(true)
    expect(await getMeta(db, "cursor")).toBe("c1")

    // 閉じている間は、平文が来続けても、取り直しを繰り返さない
    await engine.sync()
    expect(pull.mock.calls.map(([input]) => input.cursor)).toEqual(["c0", "c1"])

    open()
    await engine.sync()
    expect(pull.mock.calls[2][0].cursor).toBeUndefined()
    expect(await shownNames(key)).toEqual({ [ITEM]: "牛乳" })
    expect(await rawRows()).not.toContain("牛乳")
    expect(await getMeta(db, "heldPlaintext")).toBeUndefined()
    // 開いている間に平文が来続けても、取り直さない
    await engine.sync()
    expect(pull.mock.calls[3][0].cursor).toBe("c1")
  })

  it("印は、カーソルを進めるのと同じトランザクションで付ける（カーソルの書き込みが失敗したら、どちらも残らない）", async () => {
    const { engine, pull, close } = await setup()
    close()
    pull.mockResolvedValue(page({ items: [serverItem()] }))
    const put = db.meta.put.bind(db.meta)
    vi.spyOn(db.meta, "put").mockImplementation(((row: { key: string }) =>
      row.key === "cursor" ? Promise.reject(new Error("full")) : put(row as never)) as never)
    await engine.sync()
    expect(await getMeta(db, "heldPlaintext")).toBeUndefined()
    expect(await getMeta(db, "cursor")).toBeUndefined()
  })

  it("取り直しの途中で通信が切れても、次の同期で最初から取る", async () => {
    const { engine, pull, key, close, open } = await setup()
    close()
    pull.mockResolvedValue(page({ items: [serverItem()] }))
    await engine.sync()
    open()
    pull.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    await engine.sync()
    expect(await db.items.count()).toBe(0)
    await engine.sync()
    expect(pull.mock.calls.at(-1)![0].cursor).toBeUndefined()
    expect(await shownNames(key)).toEqual({ [ITEM]: "牛乳" })
  })

  it("削除は、値が平文でも反映し、印を付けない", async () => {
    const { engine, pull, key, close } = await setup()
    await db.items.add(localItem(ITEM, (await sealRecord(key, "items", ITEM, { name: "牛乳" })).name))
    close()
    pull.mockResolvedValue(page({ items: [serverItem({ deletedAt: TIME })] }))
    await engine.sync()
    expect(await db.items.count()).toBe(0)
    expect(await getMeta(db, "heldPlaintext")).toBeUndefined()
  })

  it("取り直しは、未送信の編集を上書きしない", async () => {
    const { engine, push, pull, store, key, close, open } = await setup()
    close()
    pull.mockResolvedValue(page({ items: [serverItem()] }))
    await engine.sync()
    open()
    await db.items.add(localItem(ITEM, (await sealRecord(key, "items", ITEM, { name: "牛乳" })).name))
    await updateItem(store, { id: ITEM, name: "豆乳" })
    // 送っている間に、もう 1 つ編集する（pull のときに未送信が残る）
    push.mockImplementationOnce(async (input) => ({
      serverTime: TIME,
      results: input.operations.map((o) => ({ opId: o.opId, status: "applied" as const })),
    }))
    pull.mockImplementation(async () => {
      await updateItem(store, { id: ITEM, name: "アーモンドミルク" })
      return page({ items: [serverItem()] })
    })
    await engine.sync()
    expect(await shownNames(key)).toEqual({ [ITEM]: "アーモンドミルク" })
    expect(await db.syncQueue.count()).toBe(1)
  })

  it("リストだけを飛ばしても、届いた e1 の商品は失われず、画面は壊れず、取り直すとそろう", async () => {
    const { engine, pull, key, close, open } = await setup()
    close()
    const entry = await sealRecord(key, "list_items", ENTRY, serverEntry())
    pull.mockResolvedValue(page({ lists: [serverList()], listItems: [entry] }))
    await engine.sync()
    expect(await queryLists(reader(key), { groupId: undefined })).toEqual([])
    expect(await queryItems(reader(key), { groupId: undefined })).toEqual([])
    expect(await queryListItems(reader(key), [LIST])).toMatchObject([{ id: ENTRY, name: "卵" }])
    open()
    await engine.sync()
    expect(await queryLists(reader(key), { groupId: undefined })).toMatchObject([{ id: LIST, name: "週末" }])
    expect(await queryListItems(reader(key), [LIST])).toMatchObject([{ id: ENTRY, name: "卵" }])
  })

  it("push の conflict で返った平文の行も、入れずに印を付ける", async () => {
    const { engine, push, key, close } = await setup()
    const sealed = await sealRecord(key, "items", ITEM, { name: "豆乳" })
    await db.items.add(localItem(ITEM, sealed.name))
    await db.syncQueue.add(queueOp(1, { type: "update", patch: sealed }))
    close()
    push.mockImplementation(async (input) => ({
      serverTime: TIME,
      results: input.operations.map((o) => ({ opId: o.opId, status: "conflict" as const, serverRow: serverItem() })),
    }) as unknown as SyncPushOutput)
    await engine.sync()
    expect(await rawRows()).not.toContain("牛乳")
    expect(await getMeta(db, "heldPlaintext")).toBe(true)
  })
})

describe("前の世代の値を積み直す", () => {
  it("端末の行が今の世代の e1 なら、その値で送り直す。前の世代のままなら送らずに残す", async () => {
    const { engine, push, key } = await setup({ generation: 2 })
    const old = await newValueKey(1)
    const current = await sealRecord(key, "items", ITEM, { name: "今の名前" })
    const stale = await sealRecord(old, "items", uuid(9), { name: "前の名前" })
    await db.items.bulkAdd([localItem(ITEM, current.name), localItem(uuid(9), stale.name)])
    await db.syncQueue.bulkAdd([
      queueOp(1, { type: "update", patch: await sealRecord(old, "items", ITEM, { name: "前の名前" }) }),
      queueOp(2, { entityId: uuid(9), type: "update", patch: stale }),
    ])
    await engine.sync()
    expect(sentOps(push).map((op) => op.patch)).toEqual([current])
    expect((await db.syncQueue.toArray()).map((op) => op.status)).toEqual(["failed"])
  })
})

it("オフラインで作った商品は、つながる前から端末の DB で e1 になる", async () => {
  const { store, key } = await setup()
  const item = await createItem(store, { name: "牛乳", quantity: 1, tagIds: [] })
  expect((await db.items.get(item.id))?.name).toMatch(/^e1\.p1\./)
  expect(await shownNames(key)).toEqual({ [item.id]: "牛乳" })
})
