// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { queryItems } from "@/hooks/data/catalogQueries"
import { queryHistory, queryList, queryListItems } from "@/hooks/data/shoppingQueries"
import { ShoppingMemosDB } from "@/lib/db"
import { KeyClosedError } from "@/modules/e2ee/application/client/e2eeSession"
import { generateDataKey, importAesKey, type DataKeyBytes, type ValueKey } from "@/modules/e2ee/domain/crypto"
import { createItem, updateItem } from "../catalogRepository"
import { createClock } from "../clock"
import type { LocalStore } from "../repository"
import { checkItem, createList, deleteHistory, deleteList, finishShopping, revertHistory } from "../shoppingRepository"

/** 暗号の処理のためのやり直し（WritePlan）を、大量の行・同時の書き込み・失敗で壊しにいく（#299 の段階 4） */
const GROUP = "22222222-2222-4222-8222-222222222222"
const NOW = Date.parse("2026-12-22T10:00:00.000Z")
let database: ShoppingMemosDB
let raw: DataKeyBytes
let key: ValueKey

/** 解いた値を覚えていない状態（ページを開き直した後）にする。同じ鍵の値で、別の CryptoKey を作る */
const forget = async () => void (key = { version: 1, key: await importAesKey(raw) })

const store = (): LocalStore => ({
  db: database,
  clock: createClock(0, () => NOW),
  queue: true,
  sealingKey: () => key,
  openKey: () => key,
})
const reader = () => ({ db: database, queue: true, openKey: () => key })
const stored = async () =>
  JSON.stringify(await Promise.all([database.tags, database.items, database.lists, database.listItems].map((t) => t.toArray())))

async function seedItems(count: number) {
  const items = []
  for (let i = 0; i < count; i++) items.push(await createItem(store(), { name: `商品${i}`, quantity: 1, tagIds: [] }))
  return items
}

async function checkAll() {
  for (const entry of await database.listItems.toArray()) await checkItem(store(), entry.id, true)
}

beforeEach(async () => {
  database = new ShoppingMemosDB(`repo-e2ee-attack-${crypto.randomUUID()}`)
  raw = generateDataKey()
  await forget()
})
afterEach(async () => {
  vi.restoreAllMocks()
  await database.delete()
})

describe("大量の行", () => {
  it("120 件の作成・完了・取り消し・削除が、解いた値のない状態からでも、やり直しの上限に当たらず終わる", async () => {
    const items = await seedItems(120)
    await forget()
    const list = await createList(store(), { name: "週末", itemIds: items.map((item) => item.id) })
    await checkAll()
    await forget()
    await finishShopping(store(), list.id, "駅前")
    await forget()
    const [history] = await queryHistory(reader(), { groupId: undefined })
    expect(history.location).toBe("駅前")
    await forget()
    await revertHistory(store(), list.id)
    await forget()
    await deleteList(store(), list.id, { deleteCatalogItems: true })
    expect(await database.items.count()).toBe(0)
    expect(await database.listItems.count()).toBe(0)
  }, 60_000)

  it("完了した履歴の削除は、同じ名前の商品だけを消す", async () => {
    const [milk] = await seedItems(1)
    await createItem(store(), { name: "残る", quantity: 1, tagIds: [] })
    const list = await createList(store(), { name: "週末", itemIds: [milk.id] })
    await checkAll()
    await finishShopping(store(), list.id, null)
    await forget()
    await deleteHistory(store(), list.id)
    expect((await queryItems(reader(), { groupId: undefined, includePurchased: true })).map((i) => i.name)).toEqual(["残る"])
  })
})

describe("同時の書き込み", () => {
  it("同じ端末で 30 件の名前とメモを同時に書き換えても、行とキューの値が一致し、平文が残らない", async () => {
    const items = await seedItems(30)
    await forget()
    await Promise.all(items.map((item, i) => updateItem(store(), { id: item.id, name: `新しい${i}`, memo: `メモ${i}` })))
    const shown = await queryItems(reader(), { groupId: undefined })
    expect(shown.map((item) => [item.name, item.memo]).sort()).toEqual(items.map((_, i) => [`新しい${i}`, `メモ${i}`]).sort())
    const all = (await stored()) + JSON.stringify(await database.syncQueue.toArray())
    expect(all).not.toContain("新しい")
    expect(all).not.toContain("メモ1")
    expect(await database.syncQueue.count()).toBe(30)
  })

  it("暗号化している間に作られた同じグループのリストの商品は、完了の対象に入る", async () => {
    const [milk, egg] = await seedItems(2)
    const list = await createList(store(), { name: "週末", itemIds: [milk.id] })
    const [template] = await database.listItems.toArray()
    await forget()
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, "decrypt").mockImplementationOnce(async (...args) => {
      await database.listItems.add({ ...template, id: egg.id, checked: true })
      return decrypt(...args)
    })
    await finishShopping(store(), list.id, null)
    const finish = (await database.syncQueue.toArray()).find((op) => op.type === "finishShopping")!
    expect(finish.patch!.checkedEntryIds).toEqual([egg.id])
  })
})

describe("書き込みの失敗", () => {
  it("暗号化の後に断られる書き込みは、行もキューも残さない", async () => {
    const [mine] = await seedItems(1)
    const other = await createItem(store(), { name: "みんなの", quantity: 1, tagIds: [], groupId: GROUP })
    const before = [await stored(), await database.syncQueue.count()]
    await forget()
    await expect(createList(store(), { name: "週末", itemIds: [mine.id, other.id] })).rejects.toThrow()
    expect([await stored(), await database.syncQueue.count()]).toEqual(before)
  })

  it("暗号化が失敗したら、行もキューも残さない", async () => {
    vi.spyOn(crypto.subtle, "encrypt").mockRejectedValue(new Error("暗号化できない"))
    await expect(createItem(store(), { name: "牛乳", quantity: 1, tagIds: [] })).rejects.toThrow()
    expect(await database.items.count()).toBe(0)
    expect(await database.syncQueue.count()).toBe(0)
  })
})

describe("鍵が閉じている間の表示", () => {
  it("リスト・リストの商品・履歴は e1 を返さず KeyClosedError にし、グループのものは読める", async () => {
    const [milk] = await seedItems(1)
    const list = await createList(store(), { name: "週末", itemIds: [milk.id] })
    await checkAll()
    await finishShopping(store(), list.id, "駅前")
    const shared = await createList(store(), { name: "みんなの", groupId: GROUP })
    const closed = { db: database, queue: true, openKey: () => null }
    await expect(queryList(closed, list.id)).rejects.toThrow(KeyClosedError)
    await expect(queryListItems(closed, [list.id])).rejects.toThrow(KeyClosedError)
    await expect(queryHistory(closed, { groupId: undefined })).rejects.toThrow(KeyClosedError)
    expect((await queryList(closed, shared.id))?.name).toBe("みんなの")
    expect(await queryHistory(closed, { groupId: GROUP })).toEqual([])
  })
})
