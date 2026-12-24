// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const notifyUsersById = vi.hoisted(() => vi.fn(async () => {}))
vi.mock("../notifyUserById", () => ({ notifyUsersById }))

import { policies, resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { notifyGroupKeyLoss } from "../groupKeyLossMail"

/** 残るメンバーへの知らせのメールの上限（#360 の design D5） */
const AFTER = new Date("2026-12-28T15:30:00Z")
const members = (count: number, prefix = "m") => Array.from({ length: count }, (_, i) => `${prefix}${i}`)
const sentTo = () => (notifyUsersById.mock.calls as unknown as [string[]][]).map(([userIds]) => userIds)

describe("グループを読めなくなる知らせのメール", () => {
  beforeEach(() => {
    notifyUsersById.mockClear()
    resetRateLimiters()
  })
  afterEach(() => vi.restoreAllMocks())

  it("残るメンバーに日時だけを知らせる。2 つのグループに入っている人にも 1 通だけ", async () => {
    const groups = [{ groupId: "g1", memberIds: ["b", "c"] }, { groupId: "g2", memberIds: ["c", "d"] }]
    await notifyGroupKeyLoss("a", groups, AFTER)
    expect(notifyUsersById).toHaveBeenCalledExactlyOnceWith(["b", "c", "d"], expect.any(String), {
      kind: "group-key-loss",
      executeAfter: AFTER,
    })
  })

  it("同じグループには、申し込む人が違っても 24 時間に 1 回だけ", async () => {
    const groups = [{ groupId: "g1", memberIds: ["b"] }]
    await notifyGroupKeyLoss("a", groups, AFTER)
    await notifyGroupKeyLoss("a", groups, AFTER)
    await notifyGroupKeyLoss("x", groups, AFTER)
    expect(sentTo()).toEqual([["b"]])
  })

  it("申し込む人ごとに、グループを替えても 20 通まで", async () => {
    await notifyGroupKeyLoss("a", [{ groupId: "g1", memberIds: members(15) }], AFTER)
    await notifyGroupKeyLoss("a", [{ groupId: "g2", memberIds: members(15, "n") }], AFTER)
    await notifyGroupKeyLoss("a", [{ groupId: "g3", memberIds: ["z"] }], AFTER)
    expect(sentTo()).toEqual([members(15), members(5, "n")])
  })

  it("回数を数えられなくても投げず、送らない", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    vi.spyOn(policies.groupKeyLossPerGroup, "check").mockRejectedValue(new Error("down"))
    await expect(notifyGroupKeyLoss("a", [{ groupId: "g1", memberIds: ["b"] }], AFTER)).resolves.toBeUndefined()
    expect(notifyUsersById).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledTimes(1)
  })
})
