import { describe, expect, it } from "vitest"
import { isPasskeyEnabled } from "../featureFlags"

describe("isPasskeyEnabled（#61 A5 D3）", () => {
  it('"true" のときだけ有効', () => {
    expect(isPasskeyEnabled("true")).toBe(true)
  })

  it.each([undefined, "", "false", "TRUE", "1"])("%o では無効", (value) => {
    expect(isPasskeyEnabled(value)).toBe(false)
  })
})
