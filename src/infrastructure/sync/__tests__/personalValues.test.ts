// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ShoppingMemosDB, type SyncQueueItem } from "@/lib/db"
import { sealRecord, UNREADABLE_TEXT } from "@/modules/e2ee/application/client/recordCipher"
import { generateDataKey, importAesKey, type ValueKey } from "@/modules/e2ee/domain/crypto"
import type { ServerRow } from "../applyServerRows"
import { hasPersonalPlaintext, needsSealing, openServerChanges, sealQueue } from "../personalValues"

/** 個人の行かどうかの見分けと、キューの書き換え（#299 の 3.3） */
const GROUP = "22222222-2222-4222-8222-222222222222"
const NOW = new Date("2026-12-22T10:00:00.000Z")
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const op = (over: Partial<SyncQueueItem>): SyncQueueItem => ({
  id: crypto.randomUUID(), seq: 1, entity: "item", entityId: uuid(1), type: "update", patch: { name: "牛乳" },
  clientTime: NOW.toISOString(), status: "pending", retryCount: 0, createdAt: NOW, ...over,
}) as SyncQueueItem

let db: ShoppingMemosDB
let key: ValueKey

beforeEach(async () => {
  db = new ShoppingMemosDB(`personal-${crypto.randomUUID()}`)
  key = { version: 1, key: await importAesKey(generateDataKey()) }
})
afterEach(async () => {
  vi.restoreAllMocks()
  await db.delete()
})

const addList = (id: string, groupId?: string) =>
  db.lists.add({ id, name: "リスト", status: "in_progress", createdAt: NOW, updatedAt: NOW, groupId })

describe("needsSealing", () => {
  it("端末の行がグループの行なら平文のまま、個人の行なら暗号化する", async () => {
    const row = { name: "牛乳", quantity: 1, tagIds: [], createdAt: NOW, updatedAt: NOW }
    await db.items.bulkAdd([{ ...row, id: uuid(1), groupId: GROUP }, { ...row, id: uuid(2) }])
    expect(await needsSealing(db, op({}))).toBe(false)
    // 端末の行を、積んだときの印より優先する（個人の行の平文を送らない）
    expect(await needsSealing(db, op({ entityId: uuid(2), groupScoped: true }))).toBe(true)
  })

  it("リストの商品は、自分の groupId ではなく親のリストで決める", async () => {
    await addList(uuid(10))
    await addList(uuid(11), GROUP)
    const entry = (listId: string, groupId?: string) =>
      op({ entity: "listItem", entityId: uuid(20), type: "create", patch: { listId, name: "卵", groupId } })
    expect(await needsSealing(db, entry(uuid(10), GROUP))).toBe(true)
    expect(await needsSealing(db, entry(uuid(11)))).toBe(false)
  })

  it("端末の行が消えていれば、積んだときの印かキューに残った作成で決め、わからなければ個人とみなす", async () => {
    expect(await needsSealing(db, op({}))).toBe(true)
    expect(await needsSealing(db, op({ groupScoped: true }))).toBe(false)
    await db.syncQueue.add(op({ type: "create", patch: { name: "牛乳", groupId: GROUP } }))
    expect(await needsSealing(db, op({}))).toBe(false)
  })

  it("暗号化する列の平文がなければ、書き換えない。空文字は平文とみなす", async () => {
    expect(await needsSealing(db, op({ patch: { quantity: 2 } }))).toBe(false)
    expect(await needsSealing(db, op({ patch: { memo: "" } }))).toBe(true)
    expect(await needsSealing(db, op({ patch: await sealRecord(key, "items", uuid(1), { name: "牛乳" }) }))).toBe(false)
  })
})

describe("sealQueue", () => {
  it("暗号化している間に値が変わった操作は、古い値で上書きせず、新しい値を暗号化する", async () => {
    const target = op({})
    await db.syncQueue.add(target)
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle)
    let changed = false
    vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (...args) => {
      if (!changed) {
        changed = true
        await db.syncQueue.update(target.id, { patch: { name: "豆乳" } })
      }
      return encrypt(...args)
    })
    await sealQueue(db, key)
    const patch = (await db.syncQueue.get(target.id))!.patch!
    const opened = await openServerChanges(db, key, { items: [{ id: uuid(1), ...patch } as ServerRow] }, true)
    expect(opened.items![0].name).toBe("豆乳")
  })
})

describe("サーバーの行", () => {
  const changes = (rows: Record<string, unknown>) => ({ tags: [], items: [], lists: [], listItems: [], ...rows }) as never

  it("個人の行の平文だけを見つけ、グループの行と消えた行は数えない", async () => {
    expect(await hasPersonalPlaintext(db, changes({ items: [{ id: uuid(1), name: "卵", groupId: GROUP }] }))).toBe(false)
    expect(
      await hasPersonalPlaintext(db, changes({ items: [{ id: uuid(1), name: "卵", groupId: null, deletedAt: NOW.toISOString() }] }))
    ).toBe(false)
    expect(await hasPersonalPlaintext(db, changes({ items: [{ id: uuid(1), name: "卵", groupId: null }] }))).toBe(true)
  })

  it("移行済みなら、個人のリストの商品の平文を受け入れない（親のリストが同じ応答か端末にある）", async () => {
    await addList(uuid(11), GROUP)
    const opened = await openServerChanges(
      db,
      key,
      changes({
        lists: [{ id: uuid(10), name: await sealRecord(key, "shopping_lists", uuid(10), { name: "週末" }).then((r) => r.name) }],
        listItems: [
          { id: uuid(20), listId: uuid(10), name: "偽物" },
          { id: uuid(21), listId: uuid(11), name: "パン" },
        ],
      }) as { lists: ServerRow[]; listItems: ServerRow[] },
      true
    )
    expect(opened.lists[0].name).toBe("週末")
    expect(opened.listItems.map((row) => row.name)).toEqual([UNREADABLE_TEXT, "パン"])
  })

  it.each([true, false])(
    "グループの行として届いた自分の e1 の値は解かない（個人の行に groupId を付けられても、名前が平文で外に出ない。移行済み: %s）",
    async (migrated) => {
      const list = await sealRecord(key, "shopping_lists", uuid(10), { name: "秘密のリスト", location: "駅前の店" })
      const item = await sealRecord(key, "items", uuid(1), { name: "秘密の品", memo: "秘密のメモ" })
      const entry = await sealRecord(key, "list_items", uuid(20), { name: "秘密の品" })
      const opened = await openServerChanges(
        db,
        key,
        changes({
          lists: [{ id: uuid(10), groupId: GROUP, ...list }],
          items: [{ id: uuid(1), groupId: GROUP, ...item }, { id: uuid(2), groupId: GROUP, name: "パン", memo: null }],
          listItems: [{ id: uuid(20), listId: uuid(10), ...entry }],
        }) as { lists: ServerRow[]; items: ServerRow[]; listItems: ServerRow[] },
        migrated
      )
      expect(opened.lists[0]).toMatchObject({ name: UNREADABLE_TEXT, location: UNREADABLE_TEXT })
      expect(opened.items[0]).toMatchObject({ name: UNREADABLE_TEXT, memo: UNREADABLE_TEXT })
      expect(opened.items[1]).toMatchObject({ name: "パン", memo: null })
      expect(opened.listItems[0]).toMatchObject({ name: UNREADABLE_TEXT })
    }
  )
})
