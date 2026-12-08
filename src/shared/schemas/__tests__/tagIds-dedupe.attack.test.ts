import { describe, expect, it } from "vitest"
import { createItemSchema, updateItemSchema } from "../item"
import { createListSchema, addNewItemToListSchema } from "../list"
import { tagIdsSchema } from "../limits"
import { createPatchSchemas, updatePatchSchemas } from "@/modules/sync/application/pushPatches"

const t = "11111111-1111-4111-8111-111111111111"
const u = "22222222-2222-4222-8222-222222222222"
const id = "33333333-3333-4333-8333-333333333333"

describe("tagIdsSchema を使う全スキーマで、重なった tagIds を 1 つにする（#285）", () => {
  it("tagIdsSchema: 最初に出た順で重なりを除く", () => {
    expect(tagIdsSchema.parse([u, t, u, t])).toEqual([u, t])
  })

  it("tagIdsSchema: 上限は重なりを除く前の件数で数える（大量の重なりも上限で断る）", () => {
    const many = Array.from({ length: 1000 }, () => t)
    expect(tagIdsSchema.safeParse(many).success).toBe(false)
  })

  it("tagIdsSchema: UUID でない値が混ざっていれば断る", () => {
    expect(tagIdsSchema.safeParse([t, "x", t]).success).toBe(false)
  })

  it("createItemSchema / updateItemSchema", () => {
    expect(createItemSchema.parse({ id, name: "a", tagIds: [t, t] }).tagIds).toEqual([t])
    expect(createItemSchema.parse({ id, name: "a" }).tagIds).toEqual([])
    expect(updateItemSchema.parse({ id, tagIds: [t, t, u] }).tagIds).toEqual([t, u])
    expect(updateItemSchema.parse({ id }).tagIds).toBeUndefined()
  })

  it("createListSchema / addNewItemToListSchema", () => {
    expect(createListSchema.parse({ name: "a", tagIds: [t, t] }).tagIds).toEqual([t])
    expect(addNewItemToListSchema.parse({ listId: id, name: "a", tagIds: [u, u] }).tagIds).toEqual([u])
    expect(addNewItemToListSchema.parse({ listId: id, name: "a" }).tagIds).toBeUndefined()
  })

  it("sync.push のパッチ: item の作成・更新、listItem の作成", () => {
    expect(createPatchSchemas.item.parse({ name: "a", tagIds: [t, t] }).tagIds).toEqual([t])
    expect(createPatchSchemas.item.parse({ name: "a" }).tagIds).toEqual([])
    expect(updatePatchSchemas.item.parse({ tagIds: [t, t, u] }).tagIds).toEqual([t, u])
    expect(createPatchSchemas.listItem.parse({ listId: id, name: "a", tagIds: [t, t] }).tagIds).toEqual([t])
  })
})
