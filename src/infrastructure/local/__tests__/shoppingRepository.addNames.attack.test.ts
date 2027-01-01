// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ShoppingMemosDB, type ShoppingItem } from "@/lib/db"
import { KeyClosedError } from "@/modules/e2ee/application/client/e2eeSession"
import type { ValueKey } from "@/modules/e2ee/domain/crypto"
import { createPatchSchemas } from "@/modules/sync/application/pushPatches"
import { newValueKey } from "@/test/valueKey"
import { createClock } from "../clock"
import type { LocalStore } from "../repository"
import { openRows } from "../rowCipher"
import { addNamesToList, createList, deleteList, ListNotOpenError } from "../shoppingRepository"

/** まとめて追加の書き込みの、途中の失敗・同時の呼び出し・取り違え（#493） */
const GROUP = "22222222-2222-4222-8222-222222222222"
const NOW = Date.parse("2027-01-01T10:00:00.000Z")
const NEW = { newListName: "買い物リスト" }

let database: ShoppingMemosDB
let other: ShoppingMemosDB
let key: ValueKey
const clock = createClock(0, () => NOW)
const guest = (db = database): LocalStore => ({ db, clock, queue: false })
const local = (db = database): LocalStore => ({ db, clock, queue: true, sealingKey: () => key, openKey: () => key })

const counts = async () => [
  await database.lists.count(), await database.listItems.count(), await database.items.count(), await database.syncQueue.count(),
]
const itemNames = async () =>
  (await openRows(local(), "items", await database.items.toArray())).map((i) => i.name).sort()

beforeEach(async () => {
  const name = `add-names-attack-${crypto.randomUUID()}`
  database = new ShoppingMemosDB(name)
  // ほかのタブ（同じ DB への別の接続）
  other = new ShoppingMemosDB(name)
  key = await newValueKey()
})
afterEach(async () => {
  other.close()
  await database.delete()
})

describe("途中の失敗", () => {
  it.each(["lists", "items", "listItems", "syncQueue"] as const)(
    "%s の何番目の書き込みで失敗しても、何も残らない",
    async (tableName) => {
      const total = { lists: 1, items: 3, listItems: 3, syncQueue: 7 }[tableName]
      for (let failAt = 1; failAt <= total; failAt++) {
        let written = 0
        const fail = () => {
          if (++written === failAt) throw new Error("書けない")
        }
        database.table(tableName).hook("creating", fail)
        await expect(addNamesToList(local(), { names: ["牛乳", "卵", "パン"], target: NEW })).rejects.toThrow("書けない")
        database.table(tableName).hook("creating").unsubscribe(fail)
        expect(await counts(), `${tableName} ${failAt}`).toEqual([0, 0, 0, 0])
      }
    }
  )

  it("途中で鍵が閉じたら、どの時点でも何も残らない", async () => {
    let succeededAt = 0
    for (let allowed = 0; allowed < 100 && !succeededAt; allowed++) {
      let calls = 0
      const closing: LocalStore = {
        ...local(),
        sealingKey: () => {
          if (++calls > allowed) throw new KeyClosedError()
          return key
        },
      }
      try {
        await addNamesToList(closing, { names: ["牛乳", "卵"], target: NEW })
        succeededAt = allowed
      } catch (error) {
        expect(error).toBeInstanceOf(KeyClosedError)
        expect(await counts(), `${allowed}`).toEqual([0, 0, 0, 0])
      }
    }
    expect(succeededAt).toBeGreaterThan(0)
    expect(await counts()).toEqual([1, 2, 2, 5])
    expect(JSON.stringify(await database.syncQueue.toArray())).not.toMatch(/牛乳|卵|買い物/)
  })
})

describe("同時に動かす", () => {
  it.each([
    ["ゲスト", guest],
    ["暗号化", local],
  ])("%s: 2 つのタブから同時に同じ名前を足しても、買いたいものは二重にできない", async (_, store) => {
    await Promise.all([
      addNamesToList(store(database), { names: ["牛乳", "卵"], target: NEW }),
      addNamesToList(store(other), { names: ["卵", "牛乳"], target: NEW }),
    ])
    expect(await database.items.count()).toBe(2)
    expect(await database.listItems.count()).toBe(4)
    expect(await itemNames()).toEqual(["卵", "牛乳"])
  })

  it.each(["完了", "削除"])("ほかのタブの%sが先に並んだら、何も足さない", async (change) => {
    const list = await createList(guest(), { name: "週末" })
    const changed =
      change === "完了" ? other.lists.update(list.id, { status: "completed" }) : deleteList(local(other), list.id)
    const adding = addNamesToList(local(), { names: ["牛乳"], target: { listId: list.id } })
    await expect(adding).rejects.toThrow(ListNotOpenError)
    await changed
    expect(await database.listItems.count()).toBe(0)
    expect(await database.items.count()).toBe(0)
    expect((await database.syncQueue.toArray()).filter((op) => op.entity !== "list")).toEqual([])
  })

  it("足している途中の削除では、親のないリストの商品が残らない", async () => {
    const list = await createList(guest(), { name: "週末" })
    const adding = addNamesToList(guest(), { names: ["牛乳", "卵"], target: { listId: list.id } })
    await Promise.all([adding, deleteList(guest(other), list.id)])
    expect(await database.lists.count()).toBe(0)
    expect(await database.listItems.count()).toBe(0)
  })
})

describe("取り違えとキューの形", () => {
  it("個人の買いたいものは、グループのリストに使わない", async () => {
    const personal: ShoppingItem = {
      id: crypto.randomUUID(), name: "牛乳", quantity: 9, memo: "個人のメモ", tagIds: [],
      createdAt: new Date(NOW), updatedAt: new Date(NOW),
    }
    await database.items.add(personal)
    const { listId } = await addNamesToList(guest(), { names: ["牛乳"], groupId: GROUP, target: NEW })
    const [entry] = await database.listItems.where("listId").equals(listId).toArray()
    expect(entry).toMatchObject({ groupId: GROUP, quantity: 1 })
    expect(entry.memo).toBeUndefined()
    expect(await database.items.where("groupId").equals(GROUP).count()).toBe(1)
  })

  it("買いたいものにある商品は、listItem の create だけを積み、メモは暗号化して sync.push の検証を通る", async () => {
    await database.items.add({
      id: crypto.randomUUID(), name: "牛乳", quantity: 2, memo: "低脂肪", tagIds: [crypto.randomUUID()],
      createdAt: new Date(NOW), updatedAt: new Date(NOW),
    })
    const list = await createList(guest(), { name: "週末" })
    await addNamesToList(local(), { names: ["牛乳"], target: { listId: list.id } })
    const ops = await database.syncQueue.toArray()
    expect(ops.map((op) => `${op.entity} ${op.type}`)).toEqual(["listItem create"])
    expect(ops[0].patch?.memo).toMatch(/^e1\./)
    expect(createPatchSchemas.listItem.safeParse(ops[0].patch).success).toBe(true)
    expect(JSON.stringify(ops)).not.toMatch(/牛乳|低脂肪/)
  })

  it("同じ名前を重ねて渡しても、1 回だけ入る", async () => {
    await addNamesToList(guest(), { names: ["牛乳", "牛乳"], target: NEW })
    expect(await counts()).toEqual([1, 1, 1, 0])
  })
})
