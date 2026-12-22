// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ShoppingMemosDB } from "@/lib/db"
import { setMeta } from "@/lib/db/meta"
import { KeyClosedError } from "@/modules/e2ee/application/client/e2eeSession"
import { openRecord, UNREADABLE_TEXT } from "@/modules/e2ee/application/client/recordCipher"
import { generateDataKey, importAesKey, type ValueKey } from "@/modules/e2ee/domain/crypto"
import { excludeItemsInActiveLists } from "@/modules/shopping/domain/services/activeListExclusion"
import { createItem, createTag, updateItem } from "../catalogRepository"
import { createClock } from "../clock"
import type { LocalStore } from "../repository"
import { addItemToList, addNewItemToList, checkItem, createList, deleteHistory, finishShopping, revertHistory } from "../shoppingRepository"

/** 積むときの暗号化と、解けない値を写さないこと（#299 の 3.3） */
const GROUP = "22222222-2222-4222-8222-222222222222"
const NOW = Date.parse("2026-12-22T10:00:00.000Z")
let database: ShoppingMemosDB
let key: ValueKey

const store = (sealingKey: LocalStore["sealingKey"] = () => key): LocalStore => ({
  db: database,
  clock: createClock(0, () => NOW),
  queue: true,
  sealingKey,
  openKey: () => key,
})
/** 端末の DB の中身すべて */
const stored = async () =>
  JSON.stringify(await Promise.all([database.tags, database.items, database.lists, database.listItems].map((t) => t.toArray())))
const queue = () => database.syncQueue.orderBy("seq").toArray()

beforeEach(async () => {
  database = new ShoppingMemosDB(`repo-e2ee-${crypto.randomUUID()}`)
  key = { version: 1, key: await importAesKey(generateDataKey()) }
})
afterEach(async () => {
  vi.restoreAllMocks()
  await database.delete()
})

describe("端末の DB とキューに入れる値の暗号化", () => {
  it("個人の商品・タグ・リスト・リストの商品の名前とメモと購入場所を、端末の行にもキューにも e1 で入れる", async () => {
    const tag = await createTag(store(), { name: "食品" })
    const item = await createItem(store(), { name: "牛乳", memo: "低脂肪", quantity: 1, tagIds: [tag.id] })
    await updateItem(store(), { id: item.id, memo: "" })
    const list = await createList(store(), { name: "週末", itemIds: [item.id] })
    const entry = await addNewItemToList(store(), { listId: list.id, name: "卵" })
    await checkItem(store(), entry.id, true)
    await finishShopping(store(), list.id, "駅前の店")

    const queued = await queue()
    const finish = queued.find((op) => op.type === "finishShopping")!
    expect(await openRecord(key, "shopping_lists", list.id, finish.patch!, true)).toMatchObject({ location: "駅前の店" })
    const wire = JSON.stringify(queued.map((op) => op.patch))
    const rows = await stored()
    for (const plain of ["食品", "牛乳", "低脂肪", "週末", "卵", "駅前の店"]) {
      expect(wire).not.toContain(plain)
      expect(rows).not.toContain(plain)
    }
    // 作った行は、読める形で返す
    expect([tag.name, item.name, list.name, entry.name]).toEqual(["食品", "牛乳", "週末", "卵"])
    expect(queued.some((op) => op.groupScoped)).toBe(false)
    const created = queued.find((op) => op.entityId === item.id)!
    expect(String(created.patch!.name)).toMatch(/^e1\.p1\./)
    // 空にしたメモも、平文（空文字）では送らない
    expect(String(created.patch!.memo)).toMatch(/^e1\.p1\./)
    expect(await openRecord(key, "items", item.id, created.patch!, true)).toMatchObject({ name: "牛乳", memo: "" })
    const row = (await database.items.get(item.id))!
    expect(await openRecord(key, "items", item.id, { name: row.name, memo: row.memo }, true)).toEqual({ name: "牛乳", memo: "" })
  })

  it("端末の行が e1 でも、完了・取り消しで同じ名前の商品を見つけ、名前の違う商品には触れない", async () => {
    const milk = await createItem(store(), { name: "牛乳", quantity: 1, tagIds: [] })
    const twin = await createItem(store(), { name: "牛乳", quantity: 2, tagIds: [] })
    const egg = await createItem(store(), { name: "卵", quantity: 1, tagIds: [] })
    const list = await createList(store(), { name: "週末", itemIds: [milk.id] })
    const [entry] = await database.listItems.toArray()
    await checkItem(store(), entry.id, true)
    await finishShopping(store(), list.id, null)
    const purchased = async () => (await database.items.filter((item) => !!item.purchasedAt).primaryKeys()).sort()
    expect(await purchased()).toEqual([milk.id, twin.id].sort())
    await revertHistory(store(), list.id)
    expect(await purchased()).toEqual([])
    expect(await database.items.get(egg.id)).toBeDefined()
  })

  it("暗号化している間にほかのタブが行を消したら、消えた行を作り直さない", async () => {
    const item = await createItem(store(), { name: "牛乳", quantity: 1, tagIds: [] })
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, "encrypt").mockImplementationOnce(async (...args) => {
      await database.items.delete(item.id)
      return encrypt(...args)
    })
    await expect(updateItem(store(), { id: item.id, name: "豆乳" })).rejects.toThrow()
    expect(await database.items.count()).toBe(0)
  })

  it("暗号化している間にほかのタブが次の世代に替えたら、前の鍵の値を入れずに断る", async () => {
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, "encrypt").mockImplementationOnce(async (...args) => {
      await setMeta(database, "dataGeneration", 2)
      return encrypt(...args)
    })
    await expect(createItem(store(), { name: "牛乳", quantity: 1, tagIds: [] })).rejects.toThrow(KeyClosedError)
    expect(await database.items.count()).toBe(0)
    expect(await queue()).toEqual([])
  })

  it("ゲストの DB は平文のまま", async () => {
    const guest = { ...store(), queue: false }
    const list = await createList(guest, { name: "週末" })
    await addNewItemToList(guest, { listId: list.id, name: "卵" })
    expect(await stored()).toContain("週末")
    expect(await stored()).not.toContain("e1.")
  })

  it("グループの商品・リスト・リストの商品は平文で積み、グループの印を付ける", async () => {
    const item = await createItem(store(), { name: "牛乳", quantity: 1, tagIds: [], groupId: GROUP })
    const list = await createList(store(), { name: "みんなの", groupId: GROUP })
    await addItemToList(store(), { listId: list.id, itemId: item.id })
    const queued = await queue()
    expect(queued.map((op) => op.patch?.name)).toEqual(["牛乳", "みんなの", "牛乳"])
    expect(queued.every((op) => op.groupScoped)).toBe(true)
    expect(await stored()).not.toContain("e1.")
  })

  it("暗号化が始まった後に鍵が閉じていれば、行もキューも変えずに断る。グループの行は書ける", async () => {
    const closed = store(() => {
      throw new KeyClosedError()
    })
    await expect(createItem(closed, { name: "牛乳", quantity: 1, tagIds: [] })).rejects.toThrow("暗号化の鍵を開いてから")
    expect(await database.items.count()).toBe(0)
    expect(await queue()).toEqual([])
    await createItem(closed, { name: "牛乳", quantity: 1, tagIds: [], groupId: GROUP })
    expect(await queue()).toHaveLength(1)
  })
})

describe("解けない値", () => {
  const row = (name: string, over = {}) => ({
    id: crypto.randomUUID(), name, quantity: 1, tagIds: [] as string[], createdAt: new Date(NOW), updatedAt: new Date(NOW), ...over,
  })

  it.each([
    ["名前", { }, UNREADABLE_TEXT],
    ["メモ", { memo: UNREADABLE_TEXT }, "牛乳"],
  ])("解けない値はリストに写さない（%s）", async (_label, over, name) => {
    const list = await createList(store(), { name: "週末" })
    await database.syncQueue.clear()
    const item = row(name, over)
    await database.items.add(item)
    await expect(addItemToList(store(), { listId: list.id, itemId: item.id })).rejects.toThrow("読めない値")
    expect(await database.listItems.count()).toBe(0)
    expect(await queue()).toEqual([])
  })

  it("タグで選んでリストを作るときは、読めない商品だけを飛ばす", async () => {
    const tagId = crypto.randomUUID()
    await database.items.bulkAdd([row(UNREADABLE_TEXT, { tagIds: [tagId] }), row("牛乳", { tagIds: [tagId] })])
    const list = await createList(store(), { name: "週末", tagIds: [tagId] })
    const entries = await database.listItems.where("listId").equals(list.id).toArray()
    expect(entries).toHaveLength(1)
    expect(await openRecord(key, "list_items", entries[0].id, { name: entries[0].name }, true)).toEqual({ name: "牛乳" })
  })

  it("読めない値を、名前やメモとして書き戻せない", async () => {
    const item = row("牛乳")
    await database.items.add(item)
    await expect(updateItem(store(), { id: item.id, name: UNREADABLE_TEXT })).rejects.toThrow()
    await expect(updateItem(store(), { id: item.id, memo: UNREADABLE_TEXT })).rejects.toThrow()
    expect(await queue()).toEqual([])
  })

  it("読めない名前どうしを同じ商品とみなして、消したり隠したりしない", async () => {
    const item = row(UNREADABLE_TEXT)
    await database.items.add(item)
    const list = { id: crypto.randomUUID(), name: "先週", status: "completed" as const, createdAt: new Date(NOW), purchasedAt: new Date(NOW) }
    await database.lists.add(list)
    await database.listItems.add({ ...row(UNREADABLE_TEXT), listId: list.id, checked: true } as never)
    await deleteHistory(store(), list.id)
    expect(await database.items.get(item.id)).toBeDefined()
    expect(excludeItemsInActiveLists([item], [UNREADABLE_TEXT])).toEqual([item])
  })
})
