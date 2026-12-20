import { describe, expect, it } from "vitest"
import { randomBytes } from "node:crypto"
import {
  decryptField,
  encryptField,
  ENVELOPE_SQL_PATTERN,
  envelopeVersion,
  FieldDecryptError,
  fieldAad,
  isEnvelope,
} from "../fieldCipher"
import { resolveFieldKeyring } from "../keyring"

const k1 = randomBytes(32).toString("base64")
const k2 = randomBytes(32).toString("base64")
const ring1 = resolveFieldKeyring({ FIELD_ENCRYPTION_KEYS: `1:${k1}`, FIELD_ENCRYPTION_ACTIVE_KEY: "1" })
const ring12 = resolveFieldKeyring({ FIELD_ENCRYPTION_KEYS: `1:${k1},2:${k2}`, FIELD_ENCRYPTION_ACTIVE_KEY: "2" })
const NAME = fieldAad("items", "name")
const MEMO = fieldAad("items", "memo")

/** base64url の 1 文字を別の文字に替える */
function flipChar(envelope: string, index: number): string {
  const chars = envelope.split("")
  chars[index] = chars[index] === "A" ? "B" : "A"
  return chars.join("")
}

describe("fieldAad", () => {
  it("テーブルと列の名前から作る", () => {
    expect(fieldAad("items", "memo")).toBe("shopping-memos:items.memo")
  })
})

describe("encryptField / decryptField", () => {
  it("s1.<版>. で始まる暗号文になり、復号すると元の値に戻る", () => {
    const envelope = encryptField("牛乳", NAME, ring1)
    expect(envelope).toMatch(/^s1\.1\.[A-Za-z0-9_-]+$/)
    expect(envelope).not.toContain("牛乳")
    expect(isEnvelope(envelope)).toBe(true)
    expect(decryptField(envelope, NAME, ring1)).toBe("牛乳")
  })

  it("空文字も暗号化して戻せる", () => {
    const envelope = encryptField("", NAME, ring1)
    expect(isEnvelope(envelope)).toBe(true)
    expect(decryptField(envelope, NAME, ring1)).toBe("")
  })

  it("同じ値を 2 回暗号化すると違う暗号文になる", () => {
    const a = encryptField("牛乳", NAME, ring1)
    const b = encryptField("牛乳", NAME, ring1)
    expect(a).not.toBe(b)
    expect(decryptField(a, NAME, ring1)).toBe("牛乳")
    expect(decryptField(b, NAME, ring1)).toBe("牛乳")
  })

  it("別の列の暗号文は復号できない", () => {
    const memo = encryptField("低脂肪", MEMO, ring1)
    expect(() => decryptField(memo, NAME, ring1)).toThrow(FieldDecryptError)
  })

  it("1 文字書き換えた暗号文は復号できない", () => {
    const envelope = encryptField("牛乳", NAME, ring1)
    const prefix = "s1.1.".length
    for (const index of [prefix, prefix + 13, envelope.length - 2]) {
      expect(() => decryptField(flipChar(envelope, index), NAME, ring1)).toThrow(FieldDecryptError)
    }
  })

  it("古い版の鍵の暗号文も読め、新しく書く値は有効な版になる", () => {
    const old = encryptField("牛乳", NAME, ring1)
    expect(decryptField(old, NAME, ring12)).toBe("牛乳")
    const fresh = encryptField("卵", NAME, ring12)
    expect(fresh.startsWith("s1.2.")).toBe(true)
    expect(envelopeVersion(fresh)).toBe(2)
    expect(envelopeVersion(old)).toBe(1)
  })

  it("鍵の版がない暗号文はエラーになる", () => {
    const fresh = encryptField("卵", NAME, ring12)
    expect(() => decryptField(fresh, NAME, ring1)).toThrow(FieldDecryptError)
  })

  it("別の鍵の暗号文はエラーになり、文言に値を入れない", () => {
    const other = resolveFieldKeyring({
      FIELD_ENCRYPTION_KEYS: `1:${randomBytes(32).toString("base64")}`,
      FIELD_ENCRYPTION_ACTIVE_KEY: "1",
    })
    const envelope = encryptField("秘密のメモ", NAME, other)
    try {
      decryptField(envelope, NAME, ring1)
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(FieldDecryptError)
      expect((e as Error).message).not.toContain("秘密のメモ")
      expect((e as Error).message).not.toContain(envelope)
    }
  })

  it("暗号文の形でない値は復号しない", () => {
    expect(() => decryptField("牛乳", NAME, ring1)).toThrow(FieldDecryptError)
  })
})

describe("isEnvelope", () => {
  const body28 = Buffer.alloc(28).toString("base64url")

  it.each([
    ["s1.2", false],
    ["s1.1.", false],
    ["s1.0." + body28, false],
    ["s2.1." + body28, false],
    ["s1.01." + body28, false],
    ["s1.1." + body28 + "=", false],
    ["s1.1." + Buffer.alloc(27).toString("base64url"), false],
    [" s1.1." + body28, false],
    ["牛乳", false],
    ["s1.1." + body28, true],
    ["s1.12." + body28, true],
    ["s1.1." + "A".repeat(38), true],
  ])("%s → %s", (value, expected) => {
    expect(isEnvelope(value)).toBe(expected)
  })
})

describe("ENVELOPE_SQL_PATTERN", () => {
  // PostgreSQL の `~` と同じ書き方の正規表現を JS で評価し、isEnvelope と答えが同じことを確かめる（実 DB は backfill.db.test.ts）
  const sqlLike = new RegExp(ENVELOPE_SQL_PATTERN)
  const body = (n: number) => "A".repeat(n)

  it("本体の長さの境目（37 文字と 38 文字）で isEnvelope と同じ答えになる", () => {
    for (let n = 30; n <= 45; n++) {
      const value = `s1.1.${body(n)}`
      expect(sqlLike.test(value)).toBe(isEnvelope(value))
    }
    expect(isEnvelope(`s1.1.${body(37)}`)).toBe(false)
    expect(isEnvelope(`s1.1.${body(38)}`)).toBe(true)
  })

  it("暗号文・平文・形の近い値で isEnvelope と同じ答えになる", () => {
    const samples = [
      encryptField("牛乳", NAME, ring1),
      encryptField("", NAME, ring12),
      "牛乳",
      "s1.2",
      "s1.0." + body(40),
      "s2.1." + body(40),
      "s1.1." + body(39) + "=",
      "s1.1." + body(39) + "é",
      "s1.12." + body(38),
      " s1.1." + body(40),
    ]
    for (const value of samples) expect(sqlLike.test(value)).toBe(isEnvelope(value))
  })
})
