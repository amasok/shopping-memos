import { describe, expect, it } from "vitest"
import { REQUEST_LIMITS } from "@/shared/schemas/limits"
import { compoundPatchSchemas, legacyCompoundPatchSchemas } from "../application/pushPatches"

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

describe("複合操作の patch（版 1。段階 3 で消す）", () => {
  const { finishShopping, revertHistory } = legacyCompoundPatchSchemas

  it("今までの形（itemIds なし）を受け付ける", () => {
    expect(finishShopping.safeParse({}).success).toBe(true)
    expect(finishShopping.safeParse({ location: "店" }).success).toBe(true)
    expect(revertHistory.safeParse({}).success).toBe(true)
  })

  it("版 2 のアプリが積んだ itemIds・checkedEntryIds も受け付ける", () => {
    expect(finishShopping.safeParse({ itemIds: [A], checkedEntryIds: [B] }).success).toBe(true)
    expect(revertHistory.safeParse({ itemIds: [A] }).success).toBe(true)
  })

  it("itemIds があっても UUID の形と上限は確かめ、未知のフィールドは断る", () => {
    expect(finishShopping.safeParse({ itemIds: ["x"] }).success).toBe(false)
    expect(revertHistory.safeParse({ itemIds: uuids(REQUEST_LIMITS.compoundItemIds + 1) }).success).toBe(false)
    expect(revertHistory.safeParse({ checkedEntryIds: [A] }).success).toBe(false)
    expect(finishShopping.safeParse({ status: "completed" }).success).toBe(false)
  })
})
