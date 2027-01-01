import { describe, expect, it } from "vitest"
import { clipPastedText, PASTE_LIMITS } from "@/shared/schemas/pasteLimits"
import { parsePastedItems, withoutCutLine } from "../pastedItems"

const parse = (text: string) => parsePastedItems(clipPastedText(text))
const names = (text: string) => parse(text).rows.map((row) => row.name)

describe("文を商品の行に分ける（#493）", () => {
  it("空の行を捨てて同じ名前をまとめる（改行の種類が混ざってもよい）", () => {
    expect(names("牛乳\r\n\n 牛乳 \r\n卵")).toEqual(["牛乳", "卵"])
    expect(names("a\rb\u2028c\u2029d\r\ne\nf")).toEqual(["a", "b", "c", "d", "e", "f"])
  })

  it("長すぎる文は、途中で切れた行を捨てて、切ったことを返す", () => {
    const head = "牛乳\n"
    const text = head + "あ".repeat(PASTE_LIMITS.textLength)
    const clipped = clipPastedText(text)
    expect(clipped.text).toHaveLength(PASTE_LIMITS.textLength)
    expect(clipped).toMatchObject({ isClipped: true, isLastLineCut: true })
    expect(parsePastedItems(clipped).rows.map((r) => r.name)).toEqual(["牛乳"])
    // 直す欄にも、切れた行を残さない
    expect(withoutCutLine(clipped)).toBe("牛乳")
  })

  it("ちょうど行の終わりで切れたら、その行は捨てない", () => {
    const last = "卵"
    const text = " ".repeat(PASTE_LIMITS.textLength - last.length - 1) + "\n" + last
    expect(parse(text + "\nパン").rows.map((r) => r.name)).toEqual(["卵"])
    expect(clipPastedText(text)).toMatchObject({ isClipped: false, isLastLineCut: false })
    expect(names(text)).toEqual(["卵"])
  })

  it("100 行を超えた分は並べず、超えたことを返す（空の行と重なりは数えない）", () => {
    const lines = Array.from({ length: 101 }, (_, i) => `商品${i + 1}`)
    const over = parse(lines.join("\n"))
    expect(over.rows).toHaveLength(100)
    expect(over.rows.at(-1)?.name).toBe("商品100")
    expect(over.hasMoreRows).toBe(true)
    const exact = parse([...lines.slice(0, 100), "", "商品1"].join("\n"))
    expect(exact.rows).toHaveLength(100)
    expect(exact.hasMoreRows).toBe(false)
  })

  it("空白と改行だけの文は 0 行になる", () => {
    expect(parse(" \n\t\r\n　\n")).toEqual({ rows: [], hasMoreRows: false })
  })
})

describe("行の文字を整える", () => {
  it.each([
    ["・牛乳", "牛乳"],
    ["• 牛乳", "牛乳"],
    ["- 卵", "卵"],
    ["* 卵", "卵"],
    ["[ ] パン", "パン"],
    ["[X] パン", "パン"],
    ["- [x] 豆腐", "豆腐"],
    ["* [ ] 豆腐", "豆腐"],
    ["☐ 米", "米"],
    ["☑ 米", "米"],
    ["☑\uFE0F 米", "米"],
    ["-5℃の氷", "-5℃の氷"],
    ["*特価*", "*特価*"],
    ["- - 卵", "- 卵"],
    ["・[ ] 卵", "[ ] 卵"],
  ])("箇条書きの印を 1 つだけ外す: %j → %j", (line, name) => {
    expect(names(line)).toEqual([name])
  })

  it("印だけの行は捨てる", () => {
    expect(names("- \n- [ ]\n・\n卵")).toEqual(["卵"])
  })

  it("制御文字は空白にし、向きを変える文字と幅のない文字は除く", () => {
    expect(names("牛乳\t1本")).toEqual(["牛乳 1本"])
    expect(names("卵\u0000黄")).toEqual(["卵 黄"])
    expect(names("\u202Egnp.牛乳\u202C")).toEqual(["gnp.牛乳"])
    expect(names("パ\u200Bン\uFEFF\u2066\u2069\u200E\u200F\u061C")).toEqual(["パン"])
    // 除いた後に同じ名前になる行もまとめる
    expect(names("パン\nパ\u200Bン\n\u200B- パン")).toEqual(["パン"])
  })
})

describe("追加できない行", () => {
  it.each(["https://example.com/recipe", "HTTP://EXAMPLE.COM", "- https://example.com/a"])("リンクだけの行: %s", (line) => {
    expect(parse(line).rows[0].error).toBe("リンクだけの行は追加できません")
  })

  it("リンクのほかに文字があれば、商品にできる", () => {
    expect(parse("レシピ https://example.com/a\nhttps://example.com/a の牛乳").rows.map((r) => r.error)).toEqual([null, null])
  })

  it("名前の決まりに合わない行は、切り詰めずに理由を付ける", () => {
    const long = "あ".repeat(101)
    expect(parse(long).rows).toEqual([{ name: long, error: "商品名は 100 文字までです" }])
    expect(parse("あ".repeat(100)).rows[0].error).toBeNull()
    expect(parse("\u00AD").rows[0].error).toBe("見えない文字だけの商品名は使えません")
    expect(parse("e1.AAAA").rows[0].error).not.toBeNull()
    expect(parse("（読めない値）").rows[0].error).not.toBeNull()
  })
})
