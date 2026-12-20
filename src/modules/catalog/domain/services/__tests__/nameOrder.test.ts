import { describe, expect, it } from "vitest"
import { compareNames, sortByName } from "../nameOrder"

describe("compareNames", () => {
  it("UTF-16 のコード単位の順に比べる（大文字は小文字より前、漢字はかなより後）", () => {
    expect(compareNames("Banana", "apple")).toBeLessThan(0)
    expect(compareNames("日用品", "食品")).toBeLessThan(0)
    expect(compareNames("エンタメ", "日用品")).toBeLessThan(0)
    expect(compareNames("牛乳", "牛乳")).toBe(0)
    expect(compareNames("b", "a")).toBeGreaterThan(0)
  })
})

describe("sortByName", () => {
  it("名前の文字コードの順に並べ、元の配列は変えない", () => {
    const rows = [{ name: "食品" }, { name: "日用品" }, { name: "Banana" }, { name: "apple" }]
    expect(sortByName(rows).map((r) => r.name)).toEqual(["Banana", "apple", "日用品", "食品"])
    expect(rows.map((r) => r.name)).toEqual(["食品", "日用品", "Banana", "apple"])
  })

  it("同じ名前は元の順を保つ", () => {
    const rows = [
      { name: "b", id: 1 },
      { name: "a", id: 2 },
      { name: "b", id: 3 },
    ]
    expect(sortByName(rows).map((r) => r.id)).toEqual([2, 1, 3])
  })
})
