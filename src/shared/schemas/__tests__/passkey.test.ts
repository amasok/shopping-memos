// @vitest-environment node
import { describe, it, expect } from "vitest"
import { DEFAULT_PASSKEY_NAME, PASSKEY_NAME_MAX_LENGTH, passkeyNameSchema } from "../passkey"

describe("パスキーの名前の検証（#61 A5 D4）", () => {
  it("前後の空白を除いた名前を返す", () => {
    expect(passkeyNameSchema.parse("  iPhone  ")).toBe("iPhone")
  })

  it("全角の英数字は NFKC で半角にする", () => {
    expect(passkeyNameSchema.parse("ｉＰｈｏｎｅ")).toBe("iPhone")
  })

  it.each([undefined, "", "   "])("名前がない（%o）なら「パスキー」にする", (input) => {
    expect(passkeyNameSchema.parse(input)).toBe(DEFAULT_PASSKEY_NAME)
    expect(DEFAULT_PASSKEY_NAME).toBe("パスキー")
  })

  it("32 文字までは受け付ける", () => {
    expect(PASSKEY_NAME_MAX_LENGTH).toBe(32)
    expect(passkeyNameSchema.parse("あ".repeat(32))).toBe("あ".repeat(32))
  })

  it("33 文字の名前は受け付けない", () => {
    expect(passkeyNameSchema.safeParse("あ".repeat(33)).success).toBe(false)
  })

  it("絵文字はコードポイントで数える（32 個は通り、33 個は断る）", () => {
    expect(passkeyNameSchema.safeParse("😀".repeat(32)).success).toBe(true)
    expect(passkeyNameSchema.safeParse("😀".repeat(33)).success).toBe(false)
  })

  it.each([
    ["改行", "i\nPhone"],
    ["復帰", "i\rPhone"],
    ["タブ", "i\tPhone"],
    ["NUL", "i\u0000Phone"],
    ["向きを変える文字", "i‮Phone"],
    ["ゼロ幅の文字", "i​Phone"],
    ["行の区切り", "i Phone"],
    ["段落の区切り", "i Phone"],
  ])("%s を含む名前は受け付けない", (_label, input) => {
    expect(passkeyNameSchema.safeParse(input).success).toBe(false)
  })

  it("文字列でない名前は受け付けない", () => {
    expect(passkeyNameSchema.safeParse(123).success).toBe(false)
  })

  it.each([
    ["ハングルの埋め字（U+3164）", "ㅤ"],
    ["ハングルの埋め字の並び", "ᅟᅠﾠ"],
    ["ブライユの空白", "⠀⠀"],
    ["異体字セレクタ", "️"],
    ["見えない文字と空白", "ㅤ ㅤ"],
  ])("見えない文字（%s）だけの名前は「パスキー」になる（#271）", (_label, input) => {
    expect(passkeyNameSchema.parse(input)).toBe("パスキー")
  })

  it("見えない文字が普通の文字に混ざっている名前はそのまま残す", () => {
    expect(passkeyNameSchema.parse("iPhone️")).toBe("iPhone️")
  })
})
