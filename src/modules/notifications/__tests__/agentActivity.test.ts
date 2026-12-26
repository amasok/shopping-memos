// @vitest-environment node
import { describe, expect, it } from "vitest"
import type { SealedValue } from "@/modules/e2ee/domain/crypto"
import { addAgentAction, parseAgentActivities, type AgentActivity } from "../domain/agentActivity"

/** グループの商品を操作したエージェントの、人ごとの内訳（#428） */
const deletion = (n: number, count = 1) => ({ id: `id-${n}`, value: `e1.g${n}` as SealedValue, count })
const deleteBy = (details: unknown, userId: string, n: number, count = 1) =>
  addAgentAction(details, { userId, itemCount: count, deleted: deletion(n, count) })
const idsOf = ({ deleted }: AgentActivity) => deleted.map(({ id }) => id)

describe("人ごとに足す", () => {
  it("最初の操作は 1 人の 1 行になり、同じ人には足し、別の人は分ける", () => {
    const first = addAgentAction(null, { userId: "a", itemCount: 2 })
    expect(first).toEqual([{ userId: "a", itemCount: 2, deleted: [] }])
    const second = addAgentAction(first, { userId: "b", itemCount: 1 })
    expect(addAgentAction(second, { userId: "a", itemCount: 3 })).toEqual([
      { userId: "a", itemCount: 5, deleted: [] },
      { userId: "b", itemCount: 1, deleted: [] },
    ])
  })

  it("消した商品の名前は、新しいものを先にして、その人の分に入る", () => {
    const details = deleteBy(deleteBy(deleteBy(null, "a", 1), "b", 2), "a", 3)
    expect(details.map((each) => [each.userId, idsOf(each)])).toEqual([
      ["a", ["id-3", "id-1"]],
      ["b", ["id-2"]],
    ])
  })

  // Scenario: 多くなっても人ごとの件数は落ちない
  it("25 回消すと、名前は新しい 20 回分だけになり、件数は 25 件のまま。ほかの人の分は落ちない", () => {
    let details: unknown = deleteBy(null, "b", 100)
    for (let n = 1; n <= 25; n++) details = deleteBy(details, "a", n)
    const [b, a] = parseAgentActivities(details)!
    expect(a.itemCount).toBe(25)
    expect(idsOf(a)).toEqual(Array.from({ length: 20 }, (_, i) => `id-${25 - i}`))
    expect(b).toMatchObject({ itemCount: 1, deleted: [{ id: "id-100" }] })
  })

  it("1 人の名前は 50 件までにし、超える古い呼び出しの分を落とす。件数は落とさない", () => {
    let details: unknown = null
    for (let n = 1; n <= 5; n++) details = deleteBy(details, "a", n, 20)
    const [a] = parseAgentActivities(details)!
    expect(a.itemCount).toBe(100)
    expect(idsOf(a)).toEqual(["id-5", "id-4"])
    // ちょうど 50 件は落とさない
    const [full] = deleteBy(details, "a", 6, 10)
    expect(idsOf(full)).toEqual(["id-6", "id-5", "id-4"])
  })

  it("今の details が読めない形でも、足した分だけで作り直す", () => {
    expect(addAgentAction({ broken: true }, { userId: "a", itemCount: 1 })).toEqual([
      { userId: "a", itemCount: 1, deleted: [] },
    ])
  })
})

it("ない・読めない形の details は null にする", () => {
  for (const details of [null, undefined, "x", {}, [{ userId: "a" }], [{ userId: "a", itemCount: "1", deleted: [] }]]) {
    expect(parseAgentActivities(details)).toBeNull()
  }
})
