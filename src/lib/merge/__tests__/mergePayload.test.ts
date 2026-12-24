import { describe, expect, it } from "vitest"
import { MERGE_LIMITS, MERGE_SEND_LIMITS, REQUEST_LIMITS } from "@/shared/schemas/limits"
import { splitMergeInput, type MergeInput } from "../mergePayload"

const createdAt = "2026-03-01T09:00:00.000Z"
const range = <T,>(length: number, make: (i: number) => T): T[] => Array.from({ length }, (_, i) => make(i))
const tag = (i: number) => ({ id: `t${i}`, name: "タグ", createdAt })
const item = (i: number) => ({ id: `i${i}`, name: "牛乳", quantity: 1, memo: null, tagIds: [], purchasedAt: null, createdAt })
const list = (i: number) => ({
  id: `l${i}`, name: "リスト", status: "completed" as const, createdAt, completedAt: null, purchasedAt: createdAt, location: null,
})
const listItem = (i: number) => ({
  id: `e${i}`, listId: "l0", name: "卵", quantity: 1, memo: null, tagIds: [], checked: false, createdAt,
})
const history = (i: number) => ({ id: `l${i}`, listId: `l${i}`, location: null, purchasedAt: createdAt })
const payload = (over: Partial<MergeInput>): MergeInput => ({ tags: [], items: [], lists: [], listItems: [], history: [], ...over })

const KEYS = ["tags", "items", "lists", "listItems", "history"] as const

describe("splitMergeInput: 1 回に送る件数 (#404)", () => {
  it("どの種類も、1 回に送る件数までに分け、全件を 1 度ずつ順に送る", () => {
    const data = payload({
      tags: range(101, tag), items: range(401, item), lists: range(101, list), listItems: range(201, listItem), history: range(101, history),
    })
    const chunks = splitMergeInput(data)
    for (const key of KEYS) {
      expect(Math.max(...chunks.map((chunk) => chunk[key].length)), key).toBe(MERGE_SEND_LIMITS[key])
      expect(chunks.flatMap((chunk): { id: string }[] => chunk[key]).map((row) => row.id), key).toEqual(data[key].map((row) => row.id))
    }
  })

  it("1 回に送る件数は、サーバーが受け取る上限より少ない", () => {
    for (const key of KEYS) expect(MERGE_SEND_LIMITS[key], key).toBeLessThan(MERGE_LIMITS[key])
  })

  it("1 時間に送れる回数に収まる間は小さく分け、超える量のときだけ、回数に収まるまで少しずつ増やす", () => {
    const most = MERGE_SEND_LIMITS.items * REQUEST_LIMITS.mergeCallsPerHour
    const largest = (count: number) => {
      const chunks = splitMergeInput(payload({ items: range(count, item) }))
      expect(chunks.length).toBeLessThanOrEqual(REQUEST_LIMITS.mergeCallsPerHour)
      expect(chunks.reduce((sum, chunk) => sum + chunk.items.length, 0)).toBe(count)
      return Math.max(...chunks.map((chunk) => chunk.items.length))
    }
    expect(largest(most)).toBe(200)
    expect(largest(most + 1)).toBe(250)
    expect(largest(5001)).toBe(300)
    expect(largest(16_001)).toBe(MERGE_LIMITS.items)
  })

  it("サーバーの上限いっぱいの 1 回分を分けても、1 回にまとめず、回数に収める", () => {
    const chunks = splitMergeInput(
      payload({
        tags: range(500, tag), items: range(1000, item), lists: range(500, list), listItems: range(1000, listItem), history: range(500, history),
      })
    )
    expect(chunks.length).toBeLessThanOrEqual(REQUEST_LIMITS.mergeCallsPerHour)
    for (const key of KEYS) expect(Math.max(...chunks.map((chunk) => chunk[key].length)), key).toBeLessThanOrEqual(MERGE_SEND_LIMITS[key] * 1.25)
  })

  it("回数に収まらない量でも、サーバーが受け取る件数を超えない", () => {
    const chunks = splitMergeInput(payload({ items: range(20_001, item) }))
    expect(Math.max(...chunks.map((chunk) => chunk.items.length))).toBe(MERGE_LIMITS.items)
  })

  it("送るものがなければ、1 回も送らない", () => {
    expect(splitMergeInput(payload({}))).toEqual([])
  })
})
