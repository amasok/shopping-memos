// @vitest-environment node
import { describe, it, expect } from "vitest"
import { DISPLAY_NAME_MESSAGES, displayNameSchema, updateProfileSchema } from "../profile"

function message(input: unknown): string | undefined {
  const result = displayNameSchema.safeParse(input)
  return result.success ? undefined : result.error.issues[0].message
}

const REQUIRED = DISPLAY_NAME_MESSAGES.required

describe("表示名: 見えない文字だけの名前を断る（#247・攻撃側）", () => {
  it.each([
    ["ハングルの埋め字 U+3164", "\u3164"],
    ["ハングルの埋め字 U+115F", "\u115F"],
    ["ハングルの埋め字 U+1160", "\u1160"],
    ["半角のハングルの埋め字 U+FFA0（NFKC で U+3164 になる）", "\uFFA0"],
    ["ブライユの空白 U+2800", "\u2800"],
    ["異体字セレクタだけ U+FE0F", "\uFE0F"],
    ["異体字セレクタの補助面 U+E0100", "\u{E0100}"],
    ["結合書記素ジョイナー U+034F", "\u034F"],
    ["クメール文字の見えない母音 U+17B4", "\u17B4"],
    ["埋め字と空白の混在", "\u3164 \u2800\u3000\u3164"],
    ["埋め字を空白ではさむ", " \u3164 "],
    ["全部の種類を並べる", "\u3164\u115F\u1160\uFFA0\u2800\uFE0F"],
    ["Ogham の空白 U+1680 と埋め字", "\u1680\u3164"],
    ["50 文字を超える埋め字（長さより先に空とみなす）", "\u3164".repeat(80)],
  ])("%s は「表示名を入力してください」で断る", (_label, value) => {
    expect(message(value)).toBe(REQUIRED)
  })

  it("updateProfileSchema でも断る", () => {
    const result = updateProfileSchema.safeParse({ name: "\u3164" })
    expect(result.success).toBe(false)
  })

  it("見えない文字が普通の文字に混ざっていれば通す", () => {
    expect(displayNameSchema.parse("\u3164たろう")).toBe("\u1160たろう")
    expect(displayNameSchema.parse("た\u2800ろう")).toBe("た\u2800ろう")
    expect(displayNameSchema.parse("a\u115Fb")).toBe("a\u115Fb")
  })

  it("絵文字の異体字セレクタ付きの名前は通す", () => {
    expect(displayNameSchema.parse("❤\uFE0F")).toBe("❤\uFE0F")
  })

  it("Cf の文字は、見えない文字だけでも「使えない文字」のまま（既存の順）", () => {
    expect(message("\u200B")).toBe(DISPLAY_NAME_MESSAGES.invalidChars)
    expect(message("\u3164\u200B")).toBe(DISPLAY_NAME_MESSAGES.invalidChars)
    expect(message("た\u202Eろう")).toBe(DISPLAY_NAME_MESSAGES.invalidChars)
  })

  it("改行・制御文字は「使えない文字」のまま", () => {
    expect(message("\u3164\n\u3164")).toBe(DISPLAY_NAME_MESSAGES.invalidChars)
    expect(message("\u3164\u2028\u3164")).toBe(DISPLAY_NAME_MESSAGES.invalidChars)
    expect(message("\u0000")).toBe(DISPLAY_NAME_MESSAGES.invalidChars)
  })

  it("空白だけは今までどおり「入力してください」", () => {
    expect(message(" \t ")).toBe(REQUIRED)
    expect(message("\u00A0")).toBe(REQUIRED)
  })

  it("埋め字を含めた文字数の数え方は変わらない（50 文字ちょうどは通り、51 文字は長すぎ）", () => {
    expect(displayNameSchema.parse("\u3164" + "あ".repeat(49))).toHaveLength(50)
    expect(message("\u3164" + "あ".repeat(50))).toBe(DISPLAY_NAME_MESSAGES.tooLong)
    expect(message("あ".repeat(51))).toBe(DISPLAY_NAME_MESSAGES.tooLong)
  })

  it("見えない文字の文字列を保存する値は、NFKC・trim を通した値と同じ", () => {
    expect(displayNameSchema.parse("Ｔａｒｏ\u3164")).toBe("Taro\u1160")
  })

  it("文字列でない入力は「入力してください」", () => {
    expect(message(undefined)).toBe(REQUIRED)
    expect(message(null)).toBe(REQUIRED)
  })
})
