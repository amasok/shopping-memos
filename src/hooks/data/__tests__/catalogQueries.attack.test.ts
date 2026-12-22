// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ShoppingMemosDB, type ShoppingItem } from "@/lib/db"
import { queryItems } from "../catalogQueries"

/** includeInActiveLists (#263) を壊しにいく。範囲 (グループ・個人・購入済み・タグ) は変えず、進行中のリストの除外だけを外す */
const A = "group-a"
const B = "group-b"
let db: ShoppingMemosDB
let seq = 0

async function item(name: string, over: Partial<ShoppingItem> = {}) {
  seq += 1
  const at = new Date(Date.UTC(2026, 0, 1, 0, 0, seq))
  const id = `item-${seq}`
  await db.items.add({ id, name, quantity: 1, tagIds: [], createdAt: at, updatedAt: at, ...over })
  return id
}

async function list(status: "in_progress" | "completed", names: string[], groupId?: string) {
  seq += 1
  const id = `list-${seq}`
  await db.lists.add({ id, name: "買い物", status, groupId, createdAt: new Date(), updatedAt: new Date() })
  for (const name of names) {
    seq += 1
    await db.listItems.add({ id: `li-${seq}`, listId: id, name, quantity: 1, tagIds: [], groupId, checked: false, createdAt: new Date(), updatedAt: new Date() })
  }
}

const ids = async (o: Parameters<typeof queryItems>[1]) => (await queryItems({ db, queue: false }, o)).map((i) => i.id)

beforeEach(() => {
  seq = 0
  db = new ShoppingMemosDB(`catalog-attack-${crypto.randomUUID()}`)
})
afterEach(async () => {
  await db.delete()
})

describe("queryItems: includeInActiveLists の範囲", () => {
  it("別のグループ・個人の商品は、フラグを付けても出ない", async () => {
    const a = await item("牛乳", { groupId: A })
    await item("牛乳", { groupId: B })
    await item("牛乳")
    expect(await ids({ groupId: A, includeInActiveLists: true })).toEqual([a])
    expect(await ids({ groupId: "not-a-member", includeInActiveLists: true })).toEqual([])
  })

  it("個人 (groupId undefined) では、グループの商品が出ない", async () => {
    const p = await item("牛乳")
    await item("卵", { groupId: A })
    expect(await ids({ groupId: undefined, includeInActiveLists: true })).toEqual([p])
  })

  it("フラグを付けても購入済みは includePurchased なしなら出ない", async () => {
    const open = await item("牛乳", { groupId: A })
    await item("卵", { groupId: A, purchasedAt: new Date() })
    expect(await ids({ groupId: A, includeInActiveLists: true })).toEqual([open])
  })

  it("purchasedOnly と組み合わせると、購入済みだけを進行中のリストに関係なく出す", async () => {
    await item("牛乳", { groupId: A })
    const bought = await item("卵", { groupId: A, purchasedAt: new Date() })
    await list("in_progress", ["卵"], A)
    expect(await ids({ groupId: A, purchasedOnly: true, includeInActiveLists: true })).toEqual([bought])
    expect(await ids({ groupId: A, purchasedOnly: true })).toEqual([])
  })

  it("タグの絞り込みと組み合わせても、タグのない商品は出ない", async () => {
    const t = await item("牛乳", { groupId: A, tagIds: ["x"] })
    await item("卵", { groupId: A, tagIds: ["y"] })
    await item("パン", { groupId: A })
    await list("in_progress", ["牛乳"], A)
    expect(await ids({ groupId: A, tagIds: ["x"], includeInActiveLists: true })).toEqual([t])
    expect(await ids({ groupId: A, tagIds: ["x"] })).toEqual([])
  })
})

describe("queryItems: 既定 (false) の振る舞いは今まで通り", () => {
  it("includeInActiveLists が undefined・false のどちらでも、進行中のリストの商品を除く", async () => {
    const free = await item("卵", { groupId: A })
    await item("牛乳", { groupId: A })
    await list("in_progress", ["牛乳"], A)
    expect(await ids({ groupId: A })).toEqual([free])
    expect(await ids({ groupId: A, includeInActiveLists: false })).toEqual([free])
  })

  it("同じ名前の商品が複数あれば、すべて除く。完了したリストと別のスコープは除く理由にならない", async () => {
    await item("牛乳", { groupId: A })
    await item("牛乳", { groupId: A })
    const kept = await item("卵", { groupId: A })
    await list("in_progress", ["牛乳"], A)
    await list("completed", ["卵"], A)
    await list("in_progress", ["卵"], B)
    await list("in_progress", ["卵"])
    expect(await ids({ groupId: A })).toEqual([kept])
  })

  it("フラグ付きは、進行中のリストに複数回入っている商品も重複させずに 1 件ずつ出す", async () => {
    const m = await item("牛乳", { groupId: A })
    await list("in_progress", ["牛乳", "牛乳"], A)
    await list("in_progress", ["牛乳"], A)
    expect(await ids({ groupId: A, includeInActiveLists: true })).toEqual([m])
  })
})
