import { describe, expect, it } from "vitest"
import {
  MAX_CONFIRMED_GROUPS,
  MAX_GROUP_CHOICES,
  cancelAccountDeletionInputSchema,
  groupChoicesSchema,
  requestAccountDeletionInputSchema,
} from "../accountDeletion"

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

describe("申し込みと取り消しの入力", () => {
  const input = { choices: [], confirmedKeyLossGroupIds: [], expectedUserId: "u" }
  const requests = (over: object) => requestAccountDeletionInputSchema.safeParse({ ...input, ...over }).success

  it("画面が思っている利用者を省けず、利用者を指定する値は受け取らない", () => {
    expect(requests({})).toBe(true)
    expect(requests({ expectedUserId: undefined })).toBe(false)
    expect(requests({ userId: "other" })).toBe(false)
    expect(cancelAccountDeletionInputSchema.safeParse({}).success).toBe(false)
    expect(cancelAccountDeletionInputSchema.safeParse({ expectedUserId: "u", userId: "other" }).success).toBe(false)
  })

  it("確かめたグループは上限の件数まで", () => {
    const many = (count: number) => Array.from({ length: count }, () => groupId)
    expect(requests({ confirmedKeyLossGroupIds: many(MAX_CONFIRMED_GROUPS) })).toBe(true)
    expect(requests({ confirmedKeyLossGroupIds: many(MAX_CONFIRMED_GROUPS + 1) })).toBe(false)
  })
})
