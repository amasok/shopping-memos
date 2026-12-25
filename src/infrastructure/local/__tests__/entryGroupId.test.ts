// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ShoppingMemosDB } from "@/lib/db"
import { entryGroupId, entryGroups } from "../rowCipher"

/** リストの商品のグループの決め方（#388）。どの鍵で読み書きするかがこれで決まる */
const OWN = "11111111-1111-4111-8111-111111111111"
const PARENT = "22222222-2222-4222-8222-222222222222"

describe("entryGroupId", () => {
  it.each([
    ["親のリストのグループにする（自分の groupId とずれていても）", { groupId: OWN }, { groupId: PARENT }, PARENT],
    ["自分に groupId がなくても、親のリストのグループにする", {}, { groupId: PARENT }, PARENT],
    ["親が個人のリストなら、自分に groupId があっても個人の行にする", { groupId: OWN }, {}, undefined],
    ["親の groupId が null でも、個人の行にする", { groupId: OWN }, { groupId: null }, undefined],
    ["親の groupId が空の文字列でも、個人の行にする", { groupId: OWN }, { groupId: "" }, undefined],
    ["親がなければ、自分の groupId で決める", { groupId: OWN }, undefined, OWN],
    ["親も自分の groupId もなければ、個人の行にする", {}, undefined, undefined],
    ["親がなく、自分の groupId が null なら、個人の行にする", { groupId: null }, undefined, undefined],
  ])("%s", (_name, entry, list, expected) => {
    expect(entryGroupId(entry, list)).toBe(expected)
  })
})

describe("entryGroups", () => {
  let db: ShoppingMemosDB
  beforeEach(() => {
    db = new ShoppingMemosDB(`entry-groups-${crypto.randomUUID()}`)
  })
  afterEach(async () => {
    await db.delete()
  })

  it("端末にある親のリストで決め、親がない商品だけ自分の groupId で決める", async () => {
    const at = new Date("2026-12-25T00:00:00.000Z")
    const list = { name: "リスト", status: "in_progress" as const, createdAt: at, updatedAt: at }
    await db.lists.bulkAdd([{ ...list, id: "personal" }, { ...list, id: "group", groupId: PARENT }])
    const entries = ["personal", "group", "missing"].map((listId) => ({ listId, groupId: OWN }))
    const groupOf = await entryGroups(db, entries)
    expect(entries.map(groupOf)).toEqual([undefined, PARENT, OWN])
  })
})
