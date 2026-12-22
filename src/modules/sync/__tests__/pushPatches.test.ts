import { describe, expect, it } from "vitest"
import { REQUEST_LIMITS } from "@/shared/schemas/limits"
import { mergeItemSchema, mergeListSchema } from "@/shared/schemas/sync"
import { compoundPatchSchemas, createPatchSchemas, updatePatchSchemas } from "../application/pushPatches"

/** n 件の UUID */
const uuids = (n: number) =>
  Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`)

const [A, B, C] = uuids(3)

describe("複合操作の patch（版 2。#298）", () => {
  const { finishShopping, revertHistory } = compoundPatchSchemas

  it("完了は itemIds と checkedEntryIds を受け付ける（場所は省略できる）", () => {
    expect(finishShopping.safeParse({ itemIds: [A], checkedEntryIds: [B] }).success).toBe(true)
    expect(finishShopping.safeParse({ location: "店", itemIds: [], checkedEntryIds: [] }).success).toBe(true)
  })

  it("itemIds のない完了・取り消しは断る", () => {
    expect(finishShopping.safeParse({ checkedEntryIds: [B] }).success).toBe(false)
    expect(finishShopping.safeParse({ itemIds: [A] }).success).toBe(false)
    expect(finishShopping.safeParse({}).success).toBe(false)
    expect(revertHistory.safeParse({}).success).toBe(false)
    expect(revertHistory.safeParse({ itemIds: [A] }).success).toBe(true)
  })

  it("UUID でない ID・配列でない値・未知のフィールドは断る", () => {
    expect(finishShopping.safeParse({ itemIds: ["x"], checkedEntryIds: [] }).success).toBe(false)
    expect(finishShopping.safeParse({ itemIds: [], checkedEntryIds: ["x"] }).success).toBe(false)
    expect(revertHistory.safeParse({ itemIds: A }).success).toBe(false)
    expect(revertHistory.safeParse({ itemIds: [A], status: "completed" }).success).toBe(false)
    expect(revertHistory.safeParse({ itemIds: [A], checkedEntryIds: [B] }).success).toBe(false)
  })

  it("itemIds・checkedEntryIds は 1000 件まで", () => {
    const max = uuids(REQUEST_LIMITS.compoundItemIds)
    const over = uuids(REQUEST_LIMITS.compoundItemIds + 1)
    expect(finishShopping.safeParse({ itemIds: max, checkedEntryIds: max }).success).toBe(true)
    expect(finishShopping.safeParse({ itemIds: over, checkedEntryIds: [] }).success).toBe(false)
    expect(finishShopping.safeParse({ itemIds: [], checkedEntryIds: over }).success).toBe(false)
    expect(revertHistory.safeParse({ itemIds: over }).success).toBe(false)
  })

  it("重なった ID は 1 つにする", () => {
    const parsed = finishShopping.parse({ itemIds: [A, B, A], checkedEntryIds: [C, C] })
    expect(parsed.itemIds).toEqual([A, B])
    expect(parsed.checkedEntryIds).toEqual([C])
    expect(revertHistory.parse({ itemIds: [A, A] }).itemIds).toEqual([A])
  })
})

describe("名前・メモ・購入場所の検証（#299）", () => {
  /** 本体が bytes バイトの e1 の値 */
  const e1 = (bytes: number) => `e1.p1.${Buffer.alloc(bytes, 1).toString("base64url")}`
  const { item, tag, list, listItem } = createPatchSchemas
  const createdAt = "2026-01-01T00:00:00.000Z"

  /** [名前, 列の上限のバイト数, その値の入った入力が通るか] */
  const cases: [string, number, (value: string) => boolean][] = [
    ["item.name", 300, (name) => item.safeParse({ name }).success],
    ["item.name（更新）", 300, (name) => updatePatchSchemas.item.safeParse({ name }).success],
    ["item.memo", 6000, (memo) => item.safeParse({ name: "a", memo }).success],
    ["item.memo（更新）", 6000, (memo) => updatePatchSchemas.item.safeParse({ memo }).success],
    ["tag.name", 150, (name) => tag.safeParse({ name }).success],
    ["tag.name（更新）", 150, (name) => updatePatchSchemas.tag.safeParse({ name }).success],
    ["list.name", 300, (name) => list.safeParse({ name }).success],
    ["list.name（更新）", 300, (name) => updatePatchSchemas.list.safeParse({ name }).success],
    ["listItem.name", 300, (name) => listItem.safeParse({ listId: A, name }).success],
    ["listItem.memo", 6000, (memo) => listItem.safeParse({ listId: A, name: "a", memo }).success],
    [
      "完了の location",
      300,
      (location) =>
        compoundPatchSchemas.finishShopping.safeParse({ location, itemIds: [], checkedEntryIds: [] }).success,
    ],
    ["merge の item.name", 300, (name) => mergeItemSchema.safeParse({ id: A, name, quantity: 1, tagIds: [], createdAt }).success],
    [
      "merge の list.location",
      300,
      (location) =>
        mergeListSchema.safeParse({ id: A, name: "a", status: "completed", createdAt, location }).success,
    ],
  ]

  it.each(cases)("%s: 上限の文字数の日本語の名前は平文でも通り、上限のバイト数を超える平文は断る", (_label, max, accepts) => {
    expect(accepts("あ".repeat(max / 3))).toBe(true)
    expect(accepts("a".repeat(max))).toBe(true)
    expect(accepts("a".repeat(max + 1))).toBe(false)
  })

  it.each(cases)("%s: 本体が大きすぎる e1 の値は断る", (_label, max, accepts) => {
    expect(accepts(e1(max + 28))).toBe(true)
    expect(accepts(e1(max + 29))).toBe(false)
    expect(accepts(e1(27))).toBe(false)
  })

  it("空の名前は断り、空のメモは通る", () => {
    expect(item.safeParse({ name: "" }).success).toBe(false)
    expect(item.safeParse({ name: "a", memo: "" }).success).toBe(true)
    expect(item.safeParse({ name: "a", memo: null }).success).toBe(true)
  })
})
