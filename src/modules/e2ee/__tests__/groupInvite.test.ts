import { describe, expect, it } from "vitest"
import { inviterDisplayName } from "../domain/groupInvite"

describe("招待のメールに入れる表示名（#300）", () => {
  it("ふつうの名前はそのまま使う", () => {
    expect(inviterDisplayName("山田 太郎")).toBe("山田 太郎")
  })

  it.each([
    ["空", ""],
    ["なし", null],
    ["空白だけ", " \u3000\n"],
    ["ドメイン", "evil.example"],
    ["全角のドット", "evil．example"],
    ["見えない文字を挟んだドメイン", "evil\u200b.\u200bexample"],
    ["句点で区切ったドメイン", "evil。example"],
    ["半角の句点で区切ったドメイン", "evil｡example"],
    ["URL", "https://localhost"],
    ["全角の URL", "ｈｔｔｐｓ：／／localhost"],
  ])("%s は「メンバー」に替える", (_label, name) => {
    expect(inviterDisplayName(name)).toBe("メンバー")
  })

  it("改行・向きを変える文字・かぎ括弧を除き、20 文字で切る", () => {
    expect(inviterDisplayName("太郎」\r\n\u202e「運営")).toBe("太郎 運営")
    expect(inviterDisplayName("あ".repeat(30))).toBe("あ".repeat(20))
  })
})
