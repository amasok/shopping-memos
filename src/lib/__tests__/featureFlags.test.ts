import { describe, expect, it } from "vitest"
import { isLocalFirstEnabled, isPasskeyEnabled } from "../featureFlags"

describe("isLocalFirstEnabled（NEXT_PUBLIC_LOCAL_FIRST）", () => {
  it('"true" のときだけ有効にする（未設定・ほかの値は従来のサーバーファースト）', () => {
    expect(isLocalFirstEnabled("true")).toBe(true)
    expect(isLocalFirstEnabled(undefined)).toBe(false)
    expect(isLocalFirstEnabled("false")).toBe(false)
    expect(isLocalFirstEnabled("1")).toBe(false)
  })
})

describe("isPasskeyEnabled（#61 A5 D3）", () => {
  it('"true" のときだけ有効', () => {
    expect(isPasskeyEnabled("true")).toBe(true)
  })

  it.each([undefined, "", "false", "TRUE", "1"])("%o では無効", (value) => {
    expect(isPasskeyEnabled(value)).toBe(false)
  })
})
