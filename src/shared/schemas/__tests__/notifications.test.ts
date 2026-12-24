import { describe, expect, it } from "vitest"
import { MAX_LISTED_NOTICES, markNoticesReadInputSchema } from "../notifications"

describe("markNoticesReadInputSchema", () => {
  const notice = () => ({ id: crypto.randomUUID(), createdAt: new Date() })
  const accepts = (over: object) =>
    markNoticesReadInputSchema.safeParse({ notices: [notice()], expectedUserId: "u1", ...over }).success

  it("1 件から一覧の件数までを受け付ける", () => {
    expect(accepts({})).toBe(true)
    expect(accepts({ notices: Array.from({ length: MAX_LISTED_NOTICES }, notice) })).toBe(true)
    expect(accepts({ notices: [] })).toBe(false)
    expect(accepts({ notices: Array.from({ length: MAX_LISTED_NOTICES + 1 }, notice) })).toBe(false)
  })

  it.each([
    ["利用者の指定がない", { expectedUserId: undefined }],
    ["知らない項目がある", { userId: "u2" }],
    ["ID が UUID でない", { notices: [{ ...notice(), id: "x" }] }],
    ["日時がない", { notices: [{ id: crypto.randomUUID() }] }],
    ["日時が文字列", { notices: [{ ...notice(), createdAt: "2026-01-01" }] }],
    ["日時が壊れている", { notices: [{ ...notice(), createdAt: new Date(NaN) }] }],
    ["日時が DB に入らない（未来）", { notices: [{ ...notice(), createdAt: new Date(8.64e15) }] }],
    ["日時が DB に入らない（過去）", { notices: [{ ...notice(), createdAt: new Date(-8.64e15) }] }],
  ])("%sと断る", (_label, over) => expect(accepts(over)).toBe(false))
})
