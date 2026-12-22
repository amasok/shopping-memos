// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ShoppingMemosDB } from "@/lib/db"
import { KeyClosedError } from "@/modules/e2ee/application/client/e2eeSession"
import { openRecord, UNREADABLE_TEXT } from "@/modules/e2ee/application/client/recordCipher"
import { generateDataKey, importAesKey, type ValueKey } from "@/modules/e2ee/domain/crypto"
import { excludeItemsInActiveLists } from "@/modules/shopping/domain/services/activeListExclusion"
import { createItem, createTag, updateItem } from "../catalogRepository"
import { createClock } from "../clock"
import type { LocalStore } from "../repository"
import { addItemToList, addNewItemToList, checkItem, createList, deleteHistory, finishShopping } from "../shoppingRepository"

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
})
const queue = () => database.syncQueue.orderBy("seq").toArray()

beforeEach(async () => {
  database = new ShoppingMemosDB(`repo-e2ee-${crypto.randomUUID()}`)
  key = { version: 1, key: await importAesKey(generateDataKey()) }
})
afterEach(() => database.delete())

describe("キューに積む値の暗号化", () => {
  it("個人の商品・タグ・リスト・リストの商品の名前とメモと購入場所を e1 で積み、端末の行は平文のまま", async () => {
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
    for (const plain of ["食品", "牛乳", "低脂肪", "週末", "卵", "駅前の店"]) expect(wire).not.toContain(plain)
    expect(queued.some((op) => op.groupScoped)).toBe(false)
    const created = queued.find((op) => op.entityId === item.id)!
    expect(String(created.patch!.name)).toMatch(/^e1\.p1\./)
    // 空にしたメモも、平文（空文字）では送らない
    expect(String(created.patch!.memo)).toMatch(/^e1\.p1\./)
    expect(await openRecord(key, "items", item.id, created.patch!, true)).toMatchObject({ name: "牛乳", memo: "" })
    expect((await database.items.get(item.id))?.name).toBe("牛乳")
  })

  it("グループの商品・リスト・リストの商品は平文で積み、グループの印を付ける", async () => {
    const item = await createItem(store(), { name: "牛乳", quantity: 1, tagIds: [], groupId: GROUP })
    const list = await createList(store(), { name: "みんなの", groupId: GROUP })
    await addItemToList(store(), { listId: list.id, itemId: item.id })
    const queued = await queue()
    expect(queued.map((op) => op.patch?.name)).toEqual(["牛乳", "みんなの", "牛乳"])
    expect(queued.every((op) => op.groupScoped)).toBe(true)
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
    expect(entries.map((entry) => entry.name)).toEqual(["牛乳"])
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
