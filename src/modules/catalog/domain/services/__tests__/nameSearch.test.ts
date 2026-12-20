import { describe, expect, it } from "vitest"
import { nameMatches } from "../nameSearch"

describe("nameMatches", () => {
  it("名前の一部で探せる", () => {
    const names = ["牛乳", "豆乳", "卵"]
    expect(names.filter((n) => nameMatches(n, "乳"))).toEqual(["牛乳", "豆乳"])
  })

  it("% と _ は文字そのものとして探す", () => {
    const names = ["100%ジュース", "りんご"]
    expect(names.filter((n) => nameMatches(n, "%"))).toEqual(["100%ジュース"])
    expect(names.filter((n) => nameMatches(n, "_"))).toEqual([])
  })

  it("大文字と小文字を区別する", () => {
    expect(nameMatches("Milk", "milk")).toBe(false)
    expect(nameMatches("Milk", "Mil")).toBe(true)
  })
})
