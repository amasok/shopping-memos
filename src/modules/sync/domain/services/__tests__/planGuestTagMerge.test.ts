import { describe, expect, it } from "vitest"
import { planGuestTagMerge } from "../planGuestTagMerge"

const guest = (id: string, name: string) => ({ id, name, createdAt: "2026-01-01T00:00:00.000Z" })

describe("planGuestTagMerge（#298 の D5）", () => {
  it("同じ名前の自分のタグがあるゲストのタグは送らずに、自分のタグの ID に付け替える", () => {
    const plan = planGuestTagMerge([guest("g1", "食品"), guest("g2", "日用品")], [{ id: "own1", name: "食品" }])
    expect(plan.tagsToSend.map((t) => t.id)).toEqual(["g2"])
    expect([...plan.tagIdMap]).toEqual([["g1", "own1"]])
  })

  it("ゲストの同じ名前のタグは最初の 1 つだけを送り、ほかはその ID に付け替える", () => {
    const plan = planGuestTagMerge([guest("t1", "食品"), guest("t2", "食品"), guest("t3", "食品")], [])
    expect(plan.tagsToSend.map((t) => t.id)).toEqual(["t1"])
    expect([...plan.tagIdMap]).toEqual([
      ["t2", "t1"],
      ["t3", "t1"],
    ])
  })

  it("自分のタグに同じ名前が複数あれば最初の ID を使う", () => {
    const plan = planGuestTagMerge([guest("g1", "食品")], [{ id: "a", name: "食品" }, { id: "b", name: "食品" }])
    expect([...plan.tagIdMap]).toEqual([["g1", "a"]])
  })

  it("自分のタグと同じ ID のゲストのタグ（前の取り込みで作ったもの）は送らない", () => {
    const plan = planGuestTagMerge([guest("x", "食品")], [{ id: "x", name: "食品" }])
    expect(plan.tagsToSend).toEqual([])
    expect([...plan.tagIdMap]).toEqual([["x", "x"]])
  })

  it("名前は完全一致で比べる（大文字小文字・空白の違いはまとめない）", () => {
    const plan = planGuestTagMerge([guest("g1", "Food"), guest("g2", "食品 ")], [{ id: "o", name: "food" }, { id: "p", name: "食品" }])
    expect(plan.tagsToSend.map((t) => t.id)).toEqual(["g1", "g2"])
    expect(plan.tagIdMap.size).toBe(0)
  })

  it("ゲストのタグがなければ何もしない", () => {
    const plan = planGuestTagMerge([], [{ id: "o", name: "食品" }])
    expect(plan).toEqual({ tagsToSend: [], tagIdMap: new Map() })
  })
})
