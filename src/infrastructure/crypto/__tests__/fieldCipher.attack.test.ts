import { describe, expect, it } from "vitest"
import { randomBytes } from "node:crypto"
import {
  decryptField,
  encryptField,
  envelopeVersion,
  FieldDecryptError,
  fieldAad,
  isEnvelope,
} from "../fieldCipher"
import { resolveFieldKeyring } from "../keyring"

/** 壊しにいく側のテスト（#297 段階 1）。改ざん・取り違え・形の細工・値と鍵がエラーに出ないこと */

const k1 = randomBytes(32).toString("base64")
const k2 = randomBytes(32).toString("base64")
const ring1 = resolveFieldKeyring({ FIELD_ENCRYPTION_KEYS: `1:${k1}`, FIELD_ENCRYPTION_ACTIVE_KEY: "1" })
const ring2 = resolveFieldKeyring({ FIELD_ENCRYPTION_KEYS: `1:${k1},2:${k2}`, FIELD_ENCRYPTION_ACTIVE_KEY: "2" })
const NAME = fieldAad("items", "name")

function parts(envelope: string) {
  const [scheme, version, body] = envelope.split(".")
  return { scheme, version, bytes: Buffer.from(body, "base64url") }
}
function build(p: { scheme: string; version: string; bytes: Buffer }) {
  return `${p.scheme}.${p.version}.${p.bytes.toString("base64url")}`
}

describe("改ざん（バイトごと）", () => {
  it("IV・暗号文・タグのどのバイトを 1 ビット変えても復号できない", () => {
    const envelope = encryptField("牛乳 1 本", NAME, ring1)
    const p = parts(envelope)
    for (let i = 0; i < p.bytes.length; i++) {
      const copy = Buffer.from(p.bytes)
      copy[i] ^= 0x01
      expect(() => decryptField(build({ ...p, bytes: copy }), NAME, ring1), `byte ${i}`).toThrow(FieldDecryptError)
    }
  })

  it("末尾を削る・足す・先頭を削ると復号できない", () => {
    const p = parts(encryptField("牛乳", NAME, ring1))
    for (const bytes of [
      p.bytes.subarray(0, p.bytes.length - 1),
      p.bytes.subarray(1),
      Buffer.concat([p.bytes, Buffer.from([0])]),
      Buffer.concat([Buffer.from([0]), p.bytes]),
    ]) {
      expect(() => decryptField(build({ ...p, bytes }), NAME, ring1)).toThrow(FieldDecryptError)
    }
  })

  it("版の数字だけ別の（存在する）版に書き換えると復号できない", () => {
    const envelope = encryptField("牛乳", NAME, ring2) // 版 2
    const swapped = envelope.replace("s1.2.", "s1.1.")
    expect(() => decryptField(swapped, NAME, ring2)).toThrow(FieldDecryptError)
  })

  it("末尾の使わないビットだけ違う（同じバイト列になる別表記の）暗号文は受け付けない（表記の可塑性）", () => {
    // 1 バイトの平文なら本体は 29 バイトで、base64url の最後の文字の下位 2 ビットは使われない
    const envelope = encryptField("a", NAME, ring1)
    const { bytes } = parts(envelope)
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    const last = envelope[envelope.length - 1]
    const alternatives = [...alphabet].filter((c) => {
      const alt = envelope.slice(0, -1) + c
      return c !== last && Buffer.from(alt.split(".")[2], "base64url").equals(bytes)
    })
    expect(alternatives.length).toBeGreaterThan(0)
    for (const c of alternatives) {
      expect(() => decryptField(envelope.slice(0, -1) + c, NAME, ring1)).toThrow(FieldDecryptError)
    }
  })

  it("同じ平文を 1000 回暗号化しても暗号文（IV）は重ならない", () => {
    const seen = new Set<string>()
    for (let i = 0; i < 1000; i++) seen.add(encryptField("牛乳", NAME, ring1))
    expect(seen.size).toBe(1000)
    const ivs = new Set([...seen].map((e) => parts(e).bytes.subarray(0, 12).toString("hex")))
    expect(ivs.size).toBe(1000)
  })
})

describe("列の取り違え", () => {
  it("同じ列名で表だけ違う（items.name → tags.name）暗号文は復号できない", () => {
    const envelope = encryptField("牛乳", fieldAad("items", "name"), ring1)
    expect(() => decryptField(envelope, fieldAad("tags", "name"), ring1)).toThrow(FieldDecryptError)
    expect(() => decryptField(envelope, fieldAad("list_items", "name"), ring1)).toThrow(FieldDecryptError)
  })

  it("schema の暗号化する列の AAD は、どの 2 列も重ならず、名前にドットを含まない（AAD の連結があいまいにならない）", async () => {
    const { is } = await import("drizzle-orm")
    const { PgTable } = await import("drizzle-orm/pg-core")
    const schema = await import("@/infrastructure/db/drizzle/schema")
    const { encryptedColumnInfo } = await import("@/infrastructure/db/drizzle/encryptedText")
    const aads: string[] = []
    for (const value of Object.values(schema)) {
      if (!is(value, PgTable)) continue
      for (const column of Object.values(value as unknown as Record<string, unknown>)) {
        const info = encryptedColumnInfo(column)
        if (!info) continue
        expect(info.table).not.toContain(".")
        expect(info.column).not.toContain(".")
        aads.push(fieldAad(info.table, info.column))
      }
    }
    // #297 の 12 列と、#306 の認証の記録の 8 列（data-protection の Requirement の一覧）、#300 の招待のアドレス、
    // #376 のプッシュの送り先と鍵の 3 列、#304 のトークンの名前と包み、#462 のアドレスを変えた人の IP
    expect(aads.length).toBe(27)
    expect(new Set(aads).size).toBe(aads.length)
  })
})

describe("暗号文の形の細工", () => {
  const body = randomBytes(40).toString("base64url")

  it.each([
    ["標準 base64 の +/ を含む", `s1.1.${body}+/`],
    ["= の詰め物", `s1.1.${body}==`],
    ["改行を挟む", `s1.1.${body}\n`],
    ["前後に空白", ` s1.1.${body} `],
    ["ドットが余分", `s1.1.${body}.x`],
    ["版が 0", `s1.0.${body}`],
    ["版が先頭 0", `s1.01.${body}`],
    ["版が負", `s1.-1.${body}`],
    ["版が小数", `s1.1.5.${body}`],
    ["版が空", `s1..${body}`],
    ["方式が大文字", `S1.1.${body}`],
    ["全角の数字", `s1.１.${body}`],
  ])("%s は暗号文の形ではない（isEnvelope は false、復号は FieldDecryptError）", (_label, value) => {
    expect(isEnvelope(value)).toBe(false)
    expect(envelopeVersion(value)).toBeNull()
    expect(() => decryptField(value, NAME, ring1)).toThrow(FieldDecryptError)
  })

  it("版が巨大でも例外にせず、鍵の版がないとして断る", () => {
    const value = `s1.99999999999999999999.${body}`
    expect(() => decryptField(value, NAME, ring1)).toThrow(FieldDecryptError)
  })

  it("非常に長い（1 MB）本体でも復号の失敗は FieldDecryptError で、例外は同期的に返る", () => {
    const value = `s1.1.${randomBytes(1_000_000).toString("base64url")}`
    expect(() => decryptField(value, NAME, ring1)).toThrow(FieldDecryptError)
  })

  it("暗号文の形の判定は、正規表現が長い入力で止まらない（ReDoS）", () => {
    const start = Date.now()
    isEnvelope(`s1.1.${"A".repeat(200_000)}!`)
    isEnvelope(`s1.${"1".repeat(200_000)}.`)
    expect(Date.now() - start).toBeLessThan(1000)
  })
})

describe("値・鍵がエラーに出ない", () => {
  it("復号の失敗の文言・名前・cause に、平文・暗号文・鍵が入らない", () => {
    const plain = "秘密の買い物メモ-XYZ"
    const envelope = encryptField(plain, NAME, ring1)
    const tampered = envelope.slice(0, -2) + (envelope.endsWith("AA") ? "BB" : "AA")
    const cases: Array<() => unknown> = [
      () => decryptField(tampered, NAME, ring1),
      () => decryptField(envelope, fieldAad("items", "memo"), ring1),
      () => decryptField(envelope.replace("s1.1.", "s1.7."), NAME, ring1),
    ]
    for (const run of cases) {
      let caught: unknown
      try {
        run()
      } catch (e) {
        caught = e
      }
      expect(caught).toBeInstanceOf(FieldDecryptError)
      const text = JSON.stringify({
        message: (caught as Error).message,
        name: (caught as Error).name,
        stack: (caught as Error).stack,
        cause: (caught as { cause?: unknown }).cause,
      })
      for (const secret of [plain, envelope, tampered, k1, k2, Buffer.from(k1, "base64").toString("hex")]) {
        expect(text).not.toContain(secret)
      }
    }
  })
})

describe("往復", () => {
  it.each<[string, string, string?]>([
    ["空文字", ""],
    ["NUL を含む", "a\u0000b"],
    ["単独のサロゲート（不正な UTF-16）は U+FFFD になる", "a\ud800b", "a\ufffdb"],
    ["絵文字と結合文字", "👨‍👩‍👧‍👦 e\u0301"],
    ["暗号文の形の文字列そのもの", `s1.1.${"A".repeat(38)}`],
    ["1 MB の文字列", "あ".repeat(350_000)],
  ])("%s", (_label, input, expected) => {
    const envelope = encryptField(input, NAME, ring1)
    expect(decryptField(envelope, NAME, ring1)).toBe(expected ?? input)
  })
})
