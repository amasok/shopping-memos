import { describe, expect, it } from "vitest"
import { TEXT_LIMITS } from "@/shared/schemas/limits"
import { assertField, fieldError, FieldRuleError, type FieldKind } from "../fieldRules"

const NAMES: FieldKind[] = ["itemName", "listName", "listItemName", "tagName", "groupName"]
const ALL: FieldKind[] = [...NAMES, "memo", "location"]
const E1 = `e1.p1.${"A".repeat(40)}`

describe("fieldError（書く前の名前・メモ・購入場所の検証。#299 の 3.2）", () => {
  it.each(NAMES)("%s: 普通の名前・絵文字（ゼロ幅の結合子を含む）は通る", (kind) => {
    for (const value of ["牛乳", "Milk 1L", "👨\u200d👩\u200d👧 の", "e1 の電池", "E1.5"]) {
      expect(fieldError(kind, value)).toBeNull()
    }
  })

  it.each(NAMES)("%s: 空・空白だけ・見えない文字だけは断る", (kind) => {
    for (const value of ["", "  ", "\u3000", "\u200b", "\u200b \u2060\u00ad", "\ufeff"]) {
      expect(fieldError(kind, value)).not.toBeNull()
    }
  })

  it.each(NAMES)("%s: 改行・タブ・制御文字を含む名前は断る", (kind) => {
    for (const value of ["牛\n乳", "牛\t乳", "牛\u0000乳", "牛\u0085乳"]) {
      expect(fieldError(kind, value)).toContain("使えない文字")
    }
  })

  it("メモは改行とタブを使え、ほかの制御文字は断る。空のメモは通る", () => {
    expect(fieldError("memo", "1 行目\r\n2 行目\tタブ")).toBeNull()
    expect(fieldError("memo", "")).toBeNull()
    expect(fieldError("memo", "a\u0007b")).toContain("使えない文字")
  })

  it("購入場所は改行を含められない。空は通る", () => {
    expect(fieldError("location", "駅前のスーパー")).toBeNull()
    expect(fieldError("location", "")).toBeNull()
    expect(fieldError("location", "駅前\nスーパー")).not.toBeNull()
  })

  it.each(ALL)("%s: 上限ちょうどは通り、1 文字超えると断る", (kind) => {
    const max = TEXT_LIMITS[kind]
    expect(fieldError(kind, "あ".repeat(max))).toBeNull()
    expect(fieldError(kind, "あ".repeat(max + 1))).toContain(`${max} 文字まで`)
  })

  it.each(ALL)("%s: 暗号化した値の印（e1.）で始まる文字は、サーバーが断るので、前後に空白があっても断る", (kind) => {
    expect(fieldError(kind, E1)).not.toBeNull()
    expect(fieldError(kind, "e1.memo")).not.toBeNull()
    expect(fieldError(kind, ` ${E1} `)).not.toBeNull()
  })

  it("assertField は理由を持つ例外を投げ、値を含めない。値がなければ何もしない", () => {
    expect(() => assertField("itemName", "牛乳")).not.toThrow()
    expect(() => assertField("memo", null)).not.toThrow()
    expect(() => assertField("itemName", undefined)).not.toThrow()
    expect(() => assertField("itemName", "秘密\u0000")).toThrow(FieldRuleError)
    expect(() => assertField("itemName", "秘密\u0000")).toThrow(/^商品名に使えない文字が含まれています$/)
  })
})
