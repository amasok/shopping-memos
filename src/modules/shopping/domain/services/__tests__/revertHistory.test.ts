import { describe, it, expect } from "vitest"
import { canRevert, planRevertHistory } from "../revertHistory"
import { ListStatus } from "../../value-objects/ListStatus"

const PURCHASED = new Date("2026-01-02T00:00:00.000Z")

describe("canRevert", () => {
  it("購入日時が入っているリストだけ取り消せる", () => {
    expect(canRevert({ purchasedAt: PURCHASED })).toBe(true)
    expect(canRevert({ purchasedAt: "2026-01-02T00:00:00.000Z" })).toBe(true)
    expect(canRevert({ purchasedAt: null })).toBe(false)
    expect(canRevert({ purchasedAt: undefined })).toBe(false)
  })
})

describe("planRevertHistory", () => {
  it("購入日時がないと not_completed", () => {
    expect(planRevertHistory({ purchasedAt: null })).toEqual({
      ok: false,
      reason: "not_completed",
    })
  })

  it("戻した状態は進行中で、完了日時・購入日時・場所が null。計画に商品の名前は入らない（#299）", () => {
    const plan = planRevertHistory({ purchasedAt: PURCHASED })
    expect(plan).toEqual({
      ok: true,
      listState: { status: ListStatus.IN_PROGRESS, completedAt: null, purchasedAt: null, location: null },
    })
  })
})
