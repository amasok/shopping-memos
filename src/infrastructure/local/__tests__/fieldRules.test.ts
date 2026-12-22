// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ShoppingMemosDB } from "@/lib/db"
import { createClock } from "../clock"
import type { LocalStore } from "../repository"
import { createItem, createTag, updateItem, updateTag } from "../catalogRepository"
import { addItemToList, addNewItemToList, checkItem, createList, finishShopping, updateList } from "../shoppingRepository"

/** 名前・メモの検証を、端末の DB とキューに書く前にする（#299 の 3.2。ゲストもログイン中も同じ） */

const TOO_LONG = "あ".repeat(101)
const INVISIBLE = "\u200b"
let database: ShoppingMemosDB
const store = (queue: boolean): LocalStore => ({ db: database, clock: createClock(0), queue })

beforeEach(() => {
  database = new ShoppingMemosDB(`field-rules-test-${crypto.randomUUID()}`)
})
afterEach(async () => {
  await database.delete()
})

describe.each([
  ["ログイン中", true],
  ["ゲスト", false],
])("書く前の検証（%s）", (_label, queue) => {
  it.each([
    ["101 文字の名前", TOO_LONG],
    ["ゼロ幅スペースだけの名前", INVISIBLE],
  ])("%sの商品・タグ・リスト・リストの商品は作れず、行もキューも増えない", async (_name, name) => {
    const s = store(queue)
    const list = await createList(s, { name: "週末" })
    const queued = await database.syncQueue.count()

    await expect(createItem(s, { name, quantity: 1, tagIds: [] })).rejects.toThrow()
    await expect(createTag(s, { name })).rejects.toThrow()
    await expect(createList(s, { name })).rejects.toThrow()
    await expect(addNewItemToList(s, { listId: list.id, name })).rejects.toThrow()

    expect(await database.items.count()).toBe(0)
    expect(await database.tags.count()).toBe(0)
    expect(await database.lists.count()).toBe(1)
    expect(await database.listItems.count()).toBe(0)
    expect(await database.syncQueue.count()).toBe(queued)
  })

  it("変更も断り、元の名前とメモのまま、キューも増えない", async () => {
    const s = store(queue)
    const item = await createItem(s, { name: "牛乳", quantity: 1, memo: "低脂肪", tagIds: [] })
    const tag = await createTag(s, { name: "食品" })
    const list = await createList(s, { name: "週末" })
    const queued = await database.syncQueue.toArray()

    await expect(updateItem(s, { id: item.id, name: INVISIBLE })).rejects.toThrow()
    await expect(updateItem(s, { id: item.id, memo: "あ".repeat(2001) })).rejects.toThrow()
    await expect(updateTag(s, { id: tag.id, name: "あ".repeat(51) })).rejects.toThrow()
    await expect(updateList(s, { id: list.id, name: TOO_LONG })).rejects.toThrow()

    expect(await database.items.get(item.id)).toMatchObject({ name: "牛乳", memo: "低脂肪" })
    expect((await database.tags.get(tag.id))?.name).toBe("食品")
    expect((await database.lists.get(list.id))?.name).toBe("週末")
    expect(await database.syncQueue.toArray()).toEqual(queued)
  })

  it("前からある決まりに合わない名前の商品とリストも、名前を変えない操作と完了はできる（購入場所は付けない）", async () => {
    const s = store(queue)
    const at = new Date()
    const oldName = "古い\u0007名前"
    await database.items.add({ id: "old", name: oldName, quantity: 1, tagIds: [], createdAt: at, updatedAt: at })
    await database.lists.add({ id: "list", name: oldName, status: "in_progress", createdAt: at, updatedAt: at })

    await updateItem(s, { id: "old", quantity: 3 })
    const entry = await addItemToList(s, { listId: "list", itemId: "old" })
    await checkItem(s, entry.id, true)
    await finishShopping(s, "list", oldName)

    const list = await database.lists.get("list")
    expect(list?.status).toBe("completed")
    expect(list?.location).toBeUndefined()
    const finish = (await database.syncQueue.toArray()).find((op) => op.type === "finishShopping")
    expect(finish !== undefined).toBe(queue)
    expect(finish?.patch ?? {}).not.toHaveProperty("location")
  })
})
