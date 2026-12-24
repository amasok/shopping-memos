import { describe, expect, it } from "vitest"
import { MAX_GROUP_CHOICES, groupChoicesSchema } from "../accountDeletion"

const groupId = "11111111-1111-4111-8111-111111111111"
const accepts = (value: unknown) => groupChoicesSchema.safeParse(value).success

describe("groupChoicesSchema", () => {
  it("引き継ぐ相手のある transfer と、delete を受け付ける", () => {
    expect(accepts([])).toBe(true)
    expect(accepts([{ groupId, action: "transfer", successorId: "u" }, { groupId, action: "delete" }])).toBe(true)
  })

  it("相手のない transfer・知らない action・ID でないグループ・配列でない値を断る", () => {
    expect(accepts([{ groupId, action: "transfer" }])).toBe(false)
    expect(accepts([{ groupId, action: "keep" }])).toBe(false)
    expect(accepts([{ groupId: "x", action: "delete" }])).toBe(false)
    expect(accepts({ groupId, action: "delete" })).toBe(false)
  })

  it("上限の件数までを受け付ける", () => {
    const many = (count: number) => Array.from({ length: count }, () => ({ groupId, action: "delete" }))
    expect(accepts(many(MAX_GROUP_CHOICES))).toBe(true)
    expect(accepts(many(MAX_GROUP_CHOICES + 1))).toBe(false)
  })
})
