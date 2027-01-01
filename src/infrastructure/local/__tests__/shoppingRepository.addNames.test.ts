// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ShoppingMemosDB, type ShoppingItem, type ShoppingList } from "@/lib/db"
import { GroupKeyWaitingError, type GroupKeyView } from "@/modules/e2ee/application/client/groupKeyring"
import { generateDataKey, importAesKey, type GroupDataKey, type GroupValueKey, type ValueKey } from "@/modules/e2ee/domain/crypto"
import { createPatchSchemas } from "@/modules/sync/application/pushPatches"
import { PASTE_LIMITS } from "@/shared/schemas/limits"
import { forceKind } from "@/test/forceKind"
import { newValueKey } from "@/test/valueKey"
import { createClock } from "../clock"
import type { LocalStore } from "../repository"
import { openRows } from "../rowCipher"
import { addNamesToList, createList, ListNotOpenError } from "../shoppingRepository"

/** 名前をまとめてリストに入れる（#493。openspec の shopping「選んだ行をまとめてリストに入れる」） */
const GROUP = "22222222-2222-4222-8222-222222222222"
const OTHER = "33333333-3333-4333-8333-333333333333"
const TAG = "44444444-4444-4444-8444-444444444444"
const NOW = Date.parse("2027-01-01T10:00:00.000Z")

let database: ShoppingMemosDB
let key: ValueKey
const clock = createClock(0, () => NOW)
const guest = (): LocalStore => ({ db: database, clock, queue: false })
const local = (): LocalStore => ({ db: database, clock, queue: true, sealingKey: () => key, openKey: () => key })

/** 鍵を持っている（key が null なら鍵を待っている）グループの鍵束 */
const withGroupKey = (groupKey: GroupValueKey | null): LocalStore => ({
  ...local(),
  groupKeys: () =>
    ({
      isReady: () => true,
      isPlain: () => false,
      currentKey: () => groupKey,
      keyOf: () => groupKey,
      goneKey: () => null,
    }) as unknown as GroupKeyView,
})

async function catalog(name: string, over: Partial<ShoppingItem> = {}) {
  const item: ShoppingItem = {
    id: crypto.randomUUID(), name, quantity: 1, tagIds: [], createdAt: new Date(NOW), updatedAt: new Date(NOW), ...over,
  }
  await database.items.add(item)
  return item
}
const entriesOf = (listId: string) => database.listItems.where("listId").equals(listId).toArray()
const ops = async () => (await database.syncQueue.orderBy("seq").toArray()).map((op) => `${op.entity} ${op.type}`)
const counts = async () => [
  await database.lists.count(), await database.listItems.count(), await database.items.count(), await database.syncQueue.count(),
]
const NEW = { newListName: "買い物リスト" }

beforeEach(async () => {
  database = new ShoppingMemosDB(`add-names-${crypto.randomUUID()}`)
  key = await newValueKey()
})
afterEach(async () => {
  await database.delete()
})

describe("名前をまとめてリストに入れる", () => {
  it("ゲスト: 新しいリストとカタログに入り、キューは空のまま", async () => {
    const { listId } = await addNamesToList(guest(), { names: ["牛乳", "卵"], target: NEW })
    expect(await database.lists.get(listId)).toMatchObject({ name: "買い物リスト", status: "in_progress" })
    expect((await entriesOf(listId)).map((e) => [e.name, e.quantity, e.checked]).sort()).toEqual([["卵", 1, false], ["牛乳", 1, false]])
    expect((await database.items.toArray()).map((i) => i.name).sort()).toEqual(["卵", "牛乳"])
    expect(await database.syncQueue.count()).toBe(0)
  })

  it("未購入の同じ名前の商品は、数量・メモ・タグごと入れて、二重に作らない", async () => {
    await catalog("牛乳", { quantity: 2, memo: "低脂肪", tagIds: [TAG] })
    const list = await createList(guest(), { name: "週末" })
    await addNamesToList(guest(), { names: ["牛乳", "卵"], target: { listId: list.id } })
    const entries = await entriesOf(list.id)
    expect(entries.find((e) => e.name === "牛乳")).toMatchObject({ quantity: 2, memo: "低脂肪", tagIds: [TAG] })
    expect(entries.find((e) => e.name === "卵")).toMatchObject({ quantity: 1, tagIds: [] })
    expect(await database.items.count()).toBe(2)
  })

  it("同じ名前が 2 つ以上あれば、いちばん前に作ったものを入れる", async () => {
    await catalog("牛乳", { quantity: 3, createdAt: new Date(NOW - 1000) })
    await catalog("牛乳", { quantity: 5, createdAt: new Date(NOW - 9000) })
    await catalog("牛乳", { quantity: 4, createdAt: new Date(NOW - 5000) })
    const { listId } = await addNamesToList(guest(), { names: ["牛乳"], target: NEW })
    expect((await entriesOf(listId)).map((e) => e.quantity)).toEqual([5])
  })

  it("購入済みの商品とほかのグループの商品は使わない", async () => {
    await catalog("牛乳", { quantity: 7, purchasedAt: new Date(NOW) })
    await catalog("牛乳", { quantity: 8, groupId: GROUP })
    const { listId } = await addNamesToList(guest(), { names: ["牛乳"], target: NEW })
    expect((await entriesOf(listId)).map((e) => e.quantity)).toEqual([1])
    expect(await database.items.filter((i) => i.name === "牛乳" && !i.groupId && !i.purchasedAt).count()).toBe(1)
  })

  it("途中で失敗したら、リスト・商品・キューのどれも変わらない", async () => {
    let written = 0
    const fail = () => {
      if (++written === 2) throw new Error("書けない")
    }
    database.items.hook("creating", fail)
    await expect(addNamesToList(local(), { names: ["牛乳", "卵", "パン"], target: NEW })).rejects.toThrow("書けない")
    database.items.hook("creating").unsubscribe(fail)
    expect(await counts()).toEqual([0, 0, 0, 0])
  })

  it.each<[string, Partial<ShoppingList> | null, string | undefined]>([
    ["完了した", { status: "completed" }, undefined],
    ["消えた", null, undefined],
    ["グループの違う", { groupId: OTHER }, GROUP],
    ["個人のスコープから見たグループの", { groupId: GROUP }, undefined],
  ])("%sリストには何も書かない", async (_, change, groupId) => {
    const list = await createList(guest(), { name: "週末" })
    if (change) await database.lists.update(list.id, change)
    else await database.lists.delete(list.id)
    const before = await counts()
    await expect(addNamesToList(local(), { names: ["牛乳"], groupId, target: { listId: list.id } })).rejects.toThrow(ListNotOpenError)
    expect(await counts()).toEqual(before)
  })

  it("決まりに合わない名前が 1 つでもあれば、何も書かない", async () => {
    await expect(addNamesToList(guest(), { names: ["牛乳", "あ".repeat(101)], target: NEW })).rejects.toThrow()
    await expect(addNamesToList(guest(), { names: ["牛乳"], target: { newListName: "あ".repeat(101) } })).rejects.toThrow()
    expect(await counts()).toEqual([0, 0, 0, 0])
  })

  it("個人: 端末の DB とキューの名前は e1. で、create だけが積まれ、sync.push の検証を通る", async () => {
    await addNamesToList(local(), { names: ["牛乳", "卵"], target: NEW })
    expect(await ops()).toEqual(["list create", "item create", "listItem create", "item create", "listItem create"])
    for (const row of [...(await database.items.toArray()), ...(await database.lists.toArray()), ...(await database.listItems.toArray())]) {
      expect(row.name).toMatch(/^e1\./)
    }
    for (const op of await database.syncQueue.toArray()) {
      expect(op.patch?.name).toMatch(/^e1\./)
      expect(createPatchSchemas[op.entity].safeParse(op.patch).success).toBe(true)
    }
    expect(JSON.stringify(await database.syncQueue.toArray())).not.toMatch(/牛乳|卵|買い物/)
  })

  it("個人: 暗号化した「買いたいもの」とも名前で照合する", async () => {
    await addNamesToList(local(), { names: ["牛乳"], target: NEW })
    await addNamesToList(local(), { names: ["牛乳", "卵"], target: NEW })
    const names = (await openRows(local(), "items", await database.items.toArray())).map((i) => i.name)
    expect(names.sort()).toEqual(["卵", "牛乳"])
  })

  it("メモを読めない商品は使わず、新しく作る", async () => {
    await addNamesToList(local(), { names: ["牛乳"], target: NEW })
    const [stored] = await database.items.toArray()
    // ほかの行のメモは、この行では解けない
    await database.items.update(stored.id, { memo: stored.name })
    const { listId } = await addNamesToList(local(), { names: ["牛乳"], target: NEW })
    expect((await entriesOf(listId))[0].memo).toBeUndefined()
    expect(await database.items.count()).toBe(2)
  })

  it("グループ: グループの鍵で暗号化し、鍵を待っていれば平文でも書かない", async () => {
    const groupKey: GroupValueKey = { keyId: "AAAAAAAAAAAAAAA1", key: forceKind<GroupDataKey>(await importAesKey(generateDataKey())) }
    await expect(addNamesToList(withGroupKey(null), { names: ["牛乳"], groupId: GROUP, target: NEW })).rejects.toThrow(GroupKeyWaitingError)
    expect(await counts()).toEqual([0, 0, 0, 0])

    await addNamesToList(withGroupKey(groupKey), { names: ["牛乳"], groupId: GROUP, target: NEW })
    for (const op of await database.syncQueue.toArray()) {
      expect(op).toMatchObject({ groupScoped: true, groupId: GROUP })
      expect(op.patch?.name).toMatch(/^e1\.g/)
    }
    expect((await database.items.toArray())[0].name).toMatch(/^e1\.g/)
  })

  it("上限の 100 行を新しいリストに入れても、操作は 201 で収まる", async () => {
    const names = Array.from({ length: PASTE_LIMITS.rows }, (_, i) => `商品${i}`)
    const { listId } = await addNamesToList(local(), { names, target: NEW })
    expect(await database.syncQueue.count()).toBe(201)
    expect((await entriesOf(listId)).length).toBe(100)
  })
})
