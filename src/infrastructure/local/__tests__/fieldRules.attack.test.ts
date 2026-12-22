// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ShoppingMemosDB } from "@/lib/db"
import { createClock } from "../clock"
import type { LocalStore } from "../repository"
import { createItem, createTag, updateItem } from "../catalogRepository"
import { addNewItemToList, checkItem, createList, finishShopping, updateList } from "../shoppingRepository"

/** 名前・メモの検証の境界と、すり抜けようとする値（#299 の 3.2） */
let database: ShoppingMemosDB
let store: LocalStore

beforeEach(() => {
  database = new ShoppingMemosDB(`field-rules-attack-${crypto.randomUUID()}`)
  store = { db: database, clock: createClock(0), queue: true }
})
afterEach(async () => {
  await database.delete()
})

describe("上限ちょうど", () => {
  it("100 文字の商品とリスト、50 文字のタグ、2000 文字の改行とタブを含むメモは作れる", async () => {
    const name = "あ".repeat(100)
    const memo = "a\r\n\t".repeat(500)
    await createItem(store, { name, quantity: 1, memo, tagIds: [] })
    await createTag(store, { name: "あ".repeat(50) })
    await createList(store, { name })
    expect(await database.syncQueue.count()).toBe(3)
  })

  it("文字数は UTF-16 で数える（絵文字 50 個は通り、51 個は商品名の上限を超える）", async () => {
    await createItem(store, { name: "🍎".repeat(50), quantity: 1, tagIds: [] })
    await expect(createItem(store, { name: "🍎".repeat(51), quantity: 1, tagIds: [] })).rejects.toThrow("100 文字まで")
  })
})

describe("すり抜けようとする値", () => {
  it.each([
    ["改行を含む名前", "牛乳\n卵"],
    ["タブを含む名前", "牛乳\t卵"],
    ["NUL を含む名前", "牛\u0000乳"],
    ["C1 の制御文字", "牛\u0085乳"],
    ["e1. で始まる名前", "e1.p1.abc"],
    ["前に空白を置いた e1.", "  e1.abc"],
    ["前に BOM を置いた e1.", "\ufeffe1.abc"],
    ["書式の文字と全角の空白だけ", "\u2060\u3000\u202e"],
  ])("%sは、商品でもリストの新しい商品でも断り、何も積まない", async (_label, name) => {
    const list = await createList(store, { name: "週末" })
    const queued = await database.syncQueue.count()
    await expect(createItem(store, { name, quantity: 1, tagIds: [] })).rejects.toThrow()
    await expect(addNewItemToList(store, { listId: list.id, name })).rejects.toThrow()
    await expect(updateList(store, { id: list.id, name })).rejects.toThrow()
    expect(await database.items.count()).toBe(0)
    expect(await database.listItems.count()).toBe(0)
    expect(await database.syncQueue.count()).toBe(queued)
  })

  it("リストの新しい商品のメモも確かめる", async () => {
    const list = await createList(store, { name: "週末" })
    await expect(addNewItemToList(store, { listId: list.id, name: "牛乳", memo: "e1.abc" })).rejects.toThrow()
    expect(await database.items.count()).toBe(0)
    expect(await database.listItems.count()).toBe(0)
  })

  it("メモは空にできる", async () => {
    const item = await createItem(store, { name: "牛乳", quantity: 1, memo: "低脂肪", tagIds: [] })
    await updateItem(store, { id: item.id, memo: "" })
    expect((await database.items.get(item.id))?.memo).toBe("")
  })

  it.each([
    ["100 文字", "あ".repeat(100), "あ".repeat(100)],
    ["101 文字", "あ".repeat(101), undefined],
    ["e1. で始まる値", "e1.abc", undefined],
  ])("完了の購入場所が%sのとき", async (_label, location, kept) => {
    const list = await createList(store, { name: "週末" })
    const entry = await addNewItemToList(store, { listId: list.id, name: "牛乳" })
    await checkItem(store, entry.id, true)
    await finishShopping(store, list.id, location)
    expect((await database.lists.get(list.id))?.location).toBe(kept)
    const finish = (await database.syncQueue.toArray()).find((op) => op.type === "finishShopping")
    expect((finish?.patch as { location?: string } | undefined)?.location).toBe(kept)
  })
})
