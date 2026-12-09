import { describe, expect, it } from "vitest"
import manifest from "../manifest"

describe("manifest の色（#295）", () => {
  it("manifest の色は既定のテーマに合う", () => {
    const m = manifest()
    expect(m.theme_color).toBe("#c2410c")
    expect(m.background_color).toBe("#fef7ee")
    expect(m.display).toBe("standalone")
  })
})
