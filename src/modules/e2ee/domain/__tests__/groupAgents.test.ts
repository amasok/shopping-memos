// @vitest-environment node
import { describe, expect, it } from "vitest"
import {
  disabledAgents,
  enabledAgents,
  groupAgentsState,
  pendingMemberIds,
  planAgentsNotices,
  withAllowance,
  withMember,
  withoutMember,
  type GroupAgents,
} from "../groupAgents"

const AT = new Date("2026-12-26T00:00:00Z")

/** A がオーナー。allowed の人だけが許可している、切り替えの済んだオンのグループ */
const on = (ids: string, allowed: string): GroupAgents => ({
  migratedAt: AT,
  requestedAt: AT,
  deleteAllowedAt: null,
  members: [...ids].map((userId) => ({
    userId,
    isOwner: userId === "A",
    allowedAt: allowed.includes(userId) ? AT : null,
  })),
})
const off = (ids: string): GroupAgents => ({ ...on(ids, ""), requestedAt: null })
const joining = (userId: string, allowed: boolean) => ({ userId, isOwner: false, allowedAt: allowed ? AT : null })

describe("使えるか", () => {
  // Scenario: 全員が許可するまで使えない
  it("今いる全員が許可するまで使えない", () => {
    const agents = on("ABC", "AB")
    expect(groupAgentsState(agents)).toBe("waiting")
    expect(pendingMemberIds(agents)).toEqual(["C"])
    expect(groupAgentsState(withAllowance(agents, "C", AT))).toBe("usable")
  })

  // Scenario: 許可していない人が入ると止まる
  it("使えるグループに、許可の記録のない人が加わると止まる", () => {
    const agents = on("AB", "AB")
    expect(groupAgentsState(agents)).toBe("usable")
    expect(groupAgentsState(withMember(agents, joining("C", false)))).toBe("waiting")
    expect(groupAgentsState(withMember(agents, joining("C", true)))).toBe("usable")
  })

  it("オフなら、全員の許可が残っていても使えない", () => {
    expect(groupAgentsState({ ...on("AB", "AB"), requestedAt: null })).toBe("off")
  })

  it("切り替えの済んでいないグループと、だれもいないグループでは使えない", () => {
    expect(groupAgentsState({ ...on("AB", "AB"), migratedAt: null })).toBe("off")
    expect(groupAgentsState(on("", ""))).toBe("waiting")
  })

  // Scenario: 1 人だけのグループはすぐ使える
  it("オンにするとオーナーだけが許可したことになり、1 人だけならすぐ使える", () => {
    expect(groupAgentsState(enabledAgents(off("A"), AT))).toBe("usable")
    expect(pendingMemberIds(enabledAgents(off("ABC"), AT))).toEqual(["B", "C"])
  })

  it("オフにすると、全員の許可と「削除も許す」が消える", () => {
    const after = disabledAgents({ ...on("AB", "AB"), deleteAllowedAt: AT })
    expect(after).toEqual(off("AB"))
  })
})

describe("残すお知らせ", () => {
  it("オンにすると、まだの人の全員に許可を求める", () => {
    const before = off("ABC")
    expect(planAgentsNotices(before, enabledAgents(before, AT), "A")).toEqual([
      { kind: "group_agents_requested", userIds: ["B", "C"] },
    ])
  })

  it("最後の 1 人が許可すると、その人を除く全員に知らせる", () => {
    const before = on("ABC", "AB")
    expect(planAgentsNotices(before, withAllowance(before, "C", AT), "C")).toEqual([
      { kind: "group_agents_enabled", userIds: ["A", "B"] },
    ])
  })

  it("途中の許可と、何も変わらないときは、だれにも知らせない", () => {
    const before = on("ABC", "A")
    expect(planAgentsNotices(before, withAllowance(before, "B", AT), "B")).toEqual([])
    expect(planAgentsNotices(before, before, "A")).toEqual([])
  })

  it("使えていたグループをオフにすると、オーナーを除く全員に知らせる。そろう前なら知らせない", () => {
    const usable = on("ABC", "ABC")
    expect(planAgentsNotices(usable, disabledAgents(usable), "A")).toEqual([
      { kind: "group_agents_disabled", userIds: ["B", "C"] },
    ])
    const waiting = on("ABC", "AB")
    expect(planAgentsNotices(waiting, disabledAgents(waiting), "A")).toEqual([])
  })

  it("許可の付かない人が加わると、その人に許可を求め、使えていたなら前からいる人に止まったことを知らせる", () => {
    const usable = on("AB", "AB")
    expect(planAgentsNotices(usable, withMember(usable, joining("C", false)), "A")).toEqual([
      { kind: "group_agents_disabled", userIds: ["B"] },
      { kind: "group_agents_requested", userIds: ["C"] },
    ])
    // 自分で QR を読んで加わったときも、本人に求める。前からの、まだの人には出し直さない
    const waiting = on("AB", "A")
    expect(planAgentsNotices(waiting, withMember(waiting, joining("C", false)), "C")).toEqual([
      { kind: "group_agents_requested", userIds: ["C"] },
    ])
  })

  it("許可の付く人が加わっても、だれにも知らせない", () => {
    for (const before of [on("AB", "AB"), on("AB", "A")]) {
      expect(planAgentsNotices(before, withMember(before, joining("C", true)), "A")).toEqual([])
    }
  })

  it("最後のまだの人が抜けると、去る人と操作した人を除いて知らせる", () => {
    const before = on("ABC", "AB")
    expect(planAgentsNotices(before, withoutMember(before, "C"), "C")).toEqual([
      { kind: "group_agents_enabled", userIds: ["A", "B"] },
    ])
    expect(planAgentsNotices(before, withoutMember(before, "C"), "A")).toEqual([
      { kind: "group_agents_enabled", userIds: ["B"] },
    ])
  })

  it("オフのグループの出入りでは、何も知らせない", () => {
    const before = off("ABC")
    expect(planAgentsNotices(before, withoutMember(before, "C"), "C")).toEqual([])
    expect(planAgentsNotices(before, withMember(before, joining("D", false)), "A")).toEqual([])
  })
})
