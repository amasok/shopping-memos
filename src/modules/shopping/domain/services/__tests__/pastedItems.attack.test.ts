import { describe, expect, it } from "vitest"
import { clipPastedText, PASTE_LIMITS } from "@/shared/schemas/pasteLimits"
import { parsePastedItems, withoutCutLine } from "../pastedItems"

/** 行に分ける関数の、境界と意地悪な入力（#493） */
const parse = (text: string) => parsePastedItems(clipPastedText(text))
const names = (text: string) => parse(text).rows.map((row) => row.name)
const LIMIT = PASTE_LIMITS.textLength

describe("20,000 文字の境界", () => {
  it.each(["\n", "\r", "\u2028", "\u2029"])("上限のすぐ後ろが改行（%j）なら、最後の行を捨てない", (breaker) => {
    const text = "a\n".repeat(9_999) + "卵卵" + breaker + "パン"
    expect(text.indexOf(breaker + "パン")).toBe(LIMIT)
    const clipped = clipPastedText(text)
    expect(clipped).toMatchObject({ isClipped: true, isLastLineCut: false })
    expect(names(text)).toEqual(["a", "卵卵"])
  })

  it("CRLF の CR と LF の間で切れても、最後の行を捨てない", () => {
    const text = " ".repeat(LIMIT - 3) + "\n卵\r\nパン"
    expect(text[LIMIT - 1]).toBe("\r")
    expect(names(text)).toEqual(["卵"])
    expect(withoutCutLine(clipPastedText(text))).not.toContain("パン")
  })

  it("サロゲートペアの途中で切れた行は、壊れた文字ごと捨てる", () => {
    const text = "卵\n" + "a".repeat(LIMIT - 3) + "🍎"
    const clipped = clipPastedText(text)
    expect(clipped.text.charCodeAt(LIMIT - 1)).toBe(0xd83c)
    expect(names(text)).toEqual(["卵"])
    expect(withoutCutLine(clipped)).toBe("卵")
  })

  it("商品名の 100 文字は UTF-16 の単位で数える（絵文字は 2 文字）", () => {
    expect(parse("🍎".repeat(50)).rows[0].error).toBeNull()
    expect(parse("🍎".repeat(50) + "a").rows[0].error).toBe("商品名は 100 文字までです")
  })
})

describe("意地悪な行", () => {
  it("上限いっぱいの、正規表現が戻りやすい行でも終わる", () => {
    const inputs = [
      "-" + " ".repeat(LIMIT - 2) + "x",
      "- " + "[".repeat(LIMIT - 2),
      "*" + "\u3000".repeat(LIMIT - 2) + "[",
      "x" + " ".repeat(LIMIT - 2) + "x",
      "https://" + "/".repeat(LIMIT - 10) + " x",
      "\u200B".repeat(LIMIT),
      "\u0000".repeat(LIMIT),
    ]
    for (const input of inputs) expect(parse(input).rows.length).toBeLessThanOrEqual(1)
  })

  it("1 万行を超える空でない行でも、100 行で止めて超えたことを返す", () => {
    const text = Array.from({ length: LIMIT / 2 }, (_, i) => String.fromCharCode(0x4e00 + i)).join("\n")
    const result = parse(text)
    expect(result.rows).toHaveLength(PASTE_LIMITS.rows)
    expect(result.hasMoreRows).toBe(true)
  })

  it("追加できない行も 100 行に数える", () => {
    const text = [...Array.from({ length: 100 }, (_, i) => `https://example.com/${i}`), "牛乳"].join("\n")
    const result = parse(text)
    expect(result.rows.every((row) => row.error !== null)).toBe(true)
    expect(result.hasMoreRows).toBe(true)
  })

  it("改行でない区切り（VT・FF・NEL）は空白になり、1 行のままになる", () => {
    expect(names("a\u000Bb\u000Cc\u0085d")).toEqual(["a b c d"])
  })

  it("向きを変える文字を 1 つずつ除く（範囲の端を含む）", () => {
    const hidden = "\u200B\u200E\u200F\u061C\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069\uFEFF"
    for (const char of hidden) expect(names(`牛${char}乳`), char.charCodeAt(0).toString(16)).toEqual(["牛乳"])
  })

  it("結合に使う U+200D は除かない（絵文字を分解しない）", () => {
    expect(names("👨\u200D👩\u200D👧")).toEqual(["👨\u200D👩\u200D👧"])
  })

  it("幅のない文字を挟んでも、箇条書きの印と URL を見分ける", () => {
    expect(names("\u200B-\u202E 卵")).toEqual(["卵"])
    expect(parse("ht\u200Btps://example.com/a").rows[0].error).toBe("リンクだけの行は追加できません")
    expect(parse("- [x] https://example.com/a").rows[0].error).toBe("リンクだけの行は追加できません")
  })

  it("印のように見えるが印でないものは残す", () => {
    expect(names("[] 卵\n[  ] 卵\n*卵\n-卵\n[xx] 卵")).toEqual(["[] 卵", "[  ] 卵", "*卵", "-卵", "[xx] 卵"])
  })
})
