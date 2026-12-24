import { describe, expect, it } from "vitest"
import type { SyncPullEntity } from "@/shared/schemas/sync"
import { toLocalRow, type ServerRow } from "../applyServerRows"

const ISO = "2026-03-01T09:00:00.000Z"
const AT = new Date(ISO)

/** サーバーの行（日時は ISO 文字列）と、端末に入る形。ここに書き並べた列が 1 つも漏れないことを確かめる */
const CASES: Record<SyncPullEntity, { server: ServerRow; local: ServerRow }> = {
  tags: {
    server: { id: "t", name: "食品", groupId: "g", createdAt: ISO, updatedAt: ISO },
    local: { id: "t", name: "食品", groupId: "g", createdAt: AT, updatedAt: AT },
  },
  items: {
    server: {
      id: "i", name: "牛乳", quantity: 2, memo: "低脂肪", tagIds: ["t"], groupId: "g",
      purchasedAt: ISO, createdAt: ISO, updatedAt: ISO,
    },
    local: {
      id: "i", name: "牛乳", quantity: 2, memo: "低脂肪", tagIds: ["t"], groupId: "g",
      purchasedAt: AT, createdAt: AT, updatedAt: AT,
    },
  },
  lists: {
    server: {
      id: "l", name: "週末", status: "completed", groupId: "g", location: "店",
      createdAt: ISO, completedAt: ISO, purchasedAt: ISO, updatedAt: ISO,
    },
    local: {
      id: "l", name: "週末", status: "completed", groupId: "g", location: "店",
      createdAt: AT, completedAt: AT, purchasedAt: AT, updatedAt: AT,
    },
  },
  listItems: {
    server: {
      id: "li", listId: "l", name: "卵", quantity: 1, memo: "L", tagIds: ["t"], groupId: "g", checked: false,
      createdAt: ISO, updatedAt: ISO,
    },
    local: {
      id: "li", listId: "l", name: "卵", quantity: 1, memo: "L", tagIds: ["t"], groupId: "g", checked: false,
      createdAt: AT, updatedAt: AT,
    },
  },
}

describe("toLocalRow（サーバーの行を端末の形にする）", () => {
  it.each(Object.keys(CASES) as SyncPullEntity[])("%s の列をすべて写し、日時は Date にし、端末にない列は捨てる", (table) => {
    const { server, local } = CASES[table]
    expect(toLocalRow(table, { ...server, userId: "u", deletedAt: null, fieldModifiedAt: {} })).toStrictEqual(local)
  })

  it("null の列は入れない。商品とリストの商品の tagIds は空の配列にする", () => {
    const empty = { id: "x", name: "a", groupId: null, memo: null, purchasedAt: null, location: null, tagIds: null }
    expect(toLocalRow("items", empty)).toStrictEqual({ id: "x", name: "a", tagIds: [] })
    expect(toLocalRow("listItems", empty)).toStrictEqual({ id: "x", name: "a", tagIds: [] })
    expect(toLocalRow("tags", empty)).toStrictEqual({ id: "x", name: "a" })
    expect(toLocalRow("lists", empty)).toStrictEqual({ id: "x", name: "a" })
  })
})
