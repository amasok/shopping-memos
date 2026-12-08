import { describe, it, expect } from "vitest"
import { formatQuantity, withQuantity } from "../format"

describe("数量の表示 (#264)", () => {
  it("formatQuantity は乗算記号（U+00D7）で数量を出す", () => {
    expect(formatQuantity(2)).toBe("×2")
    expect(formatQuantity(2).codePointAt(0)).toBe(0xd7)
    expect(formatQuantity(12)).toBe("×12")
    expect(formatQuantity(3)).not.toContain("x")
  })

  it("withQuantity は数量 1 なら名前だけを返す", () => {
    expect(withQuantity("卵", 1)).toBe("卵")
  })

  it("withQuantity は数量 2 以上なら名前の後ろに ×数量 を付ける", () => {
    expect(withQuantity("牛乳", 2)).toBe("牛乳 ×2")
  })
})
