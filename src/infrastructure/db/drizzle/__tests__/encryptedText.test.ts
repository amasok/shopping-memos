import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { randomBytes } from "node:crypto"
import { pgTable, text } from "drizzle-orm/pg-core"
import {
  decodeEncryptedValue,
  encodeEncryptedValue,
  EncryptedValueError,
  encryptedColumnInfo,
  encryptedText,
} from "../encryptedText"
import { decryptField, encryptField, fieldAad, isEnvelope } from "@/infrastructure/crypto/fieldCipher"
import { FieldEncryptionConfigError, resolveFieldKeyring } from "@/infrastructure/crypto/keyring"

const INFO = { table: "items", column: "name" }
const AAD = fieldAad("items", "name")
const ENV_NAMES = ["FIELD_ENCRYPTION_KEYS", "FIELD_ENCRYPTION_ACTIVE_KEY", "FIELD_ENCRYPTION_WRITE"] as const
let saved: Record<string, string | undefined>

function setEnv(values: Partial<Record<(typeof ENV_NAMES)[number], string | undefined>>) {
  for (const name of ENV_NAMES) {
    if (name in values) {
      if (values[name] === undefined) delete process.env[name]
      else process.env[name] = values[name]
    }
  }
}

const k1 = randomBytes(32).toString("base64")

beforeEach(() => {
  saved = Object.fromEntries(ENV_NAMES.map((n) => [n, process.env[n]]))
  setEnv({ FIELD_ENCRYPTION_KEYS: `1:${k1}`, FIELD_ENCRYPTION_ACTIVE_KEY: "1", FIELD_ENCRYPTION_WRITE: undefined })
})

afterEach(() => {
  setEnv(saved)
  vi.restoreAllMocks()
})

const ring = () => resolveFieldKeyring(process.env)

describe("書き込み", () => {
  it("いつも暗号化する", () => {
    const stored = encodeEncryptedValue("牛乳", INFO)
    expect(isEnvelope(stored)).toBe(true)
    expect(stored).not.toContain("牛乳")
    expect(decryptField(stored, AAD, ring())).toBe("牛乳")
  })

  it("暗号化は必須で、FIELD_ENCRYPTION_WRITE が off・空・ほかの値でも暗号化する（切り替えは見ない）", () => {
    for (const write of ["off", "", "true", undefined]) {
      setEnv({ FIELD_ENCRYPTION_WRITE: write })
      const stored = encodeEncryptedValue("牛乳", INFO)
      expect(isEnvelope(stored)).toBe(true)
      expect(decodeEncryptedValue(stored, INFO)).toBe("牛乳")
    }
  })

  it("暗号文の形の入力も暗号化して保存する（1 段だけ）", () => {
    const input = `s1.1.${"A".repeat(38)}`
    const stored = encodeEncryptedValue(input, INFO)
    expect(stored).not.toBe(input)
    expect(isEnvelope(stored)).toBe(true)
    expect(decodeEncryptedValue(stored, INFO)).toBe(input)
  })

  it("鍵の設定がおかしいと書き込みを断る", () => {
    setEnv({ FIELD_ENCRYPTION_ACTIVE_KEY: "2" })
    expect(() => encodeEncryptedValue("牛乳", INFO)).toThrow(FieldEncryptionConfigError)
  })
})

describe("読み出し（暗号化が必須）", () => {
  it("暗号文を復号して返す", () => {
    const stored = encryptField("卵", AAD, ring())
    expect(decodeEncryptedValue(stored, INFO)).toBe("卵")
  })

  it("暗号化が必須になった後は平文の値を読むとエラーにし、値をエラーとログに出さない", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    let caught: unknown
    try {
      decodeEncryptedValue("牛乳", { table: "items", column: "plain_check" })
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(EncryptedValueError)
    const dump = JSON.stringify(caught, Object.getOwnPropertyNames(caught as object))
    expect(dump).not.toContain("牛乳")
    expect(error).toHaveBeenCalledTimes(1)
    const logged = error.mock.calls.flat().join(" ")
    expect(logged).toContain("items.plain_check")
    expect(logged).not.toContain("牛乳")
  })

  it("s1. で始まっても暗号文の形でない値（知らない方式・版のないもの・短いもの）はエラーにする", () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const body = randomBytes(40).toString("base64url")
    for (const value of ["s1.2", "s1.1.abc", `s2.1.${body}`, `s1.${body}`, `s1..${body}`, `s1.x.${body}`, "", " "]) {
      expect(() => decodeEncryptedValue(value, INFO)).toThrow(EncryptedValueError)
    }
  })

  it("鍵の版のない暗号文はエラーになり、値を返さず、ログには列の名前だけを出す", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const k9 = randomBytes(32).toString("base64")
    const v9 = encryptField("牛乳", AAD, resolveFieldKeyring({ FIELD_ENCRYPTION_KEYS: `9:${k9}`, FIELD_ENCRYPTION_ACTIVE_KEY: "9" }))
    let caught: unknown
    try {
      decodeEncryptedValue(v9, { table: "items", column: "memo_log_check" })
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(EncryptedValueError)
    expect((caught as Error).message).not.toContain(v9)
    expect(error).toHaveBeenCalledTimes(1)
    const logged = error.mock.calls.flat().join(" ")
    expect(logged).toContain("items.memo_log_check")
    expect(logged).not.toContain(v9)
    expect(logged).not.toContain("牛乳")
  })

  it("同じ列の読み出しの失敗のログは 1 分に 1 回にまとめる（平文と復号できない値を合わせて）", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const bad = `s1.1.${"A".repeat(40)}`
    const info = { table: "items", column: "throttle_check" }
    expect(() => decodeEncryptedValue(bad, info)).toThrow(EncryptedValueError)
    expect(() => decodeEncryptedValue(bad, info)).toThrow(EncryptedValueError)
    expect(() => decodeEncryptedValue("牛乳", info)).toThrow(EncryptedValueError)
    expect(error).toHaveBeenCalledTimes(1)
  })

  it("鍵の設定がおかしいと、どんな値でも読み出しを断る", () => {
    setEnv({ FIELD_ENCRYPTION_ACTIVE_KEY: "2" })
    expect(() => decodeEncryptedValue("牛乳", INFO)).toThrow(FieldEncryptionConfigError)
  })
})

describe("encryptedText の列", () => {
  const table = pgTable("items", {
    id: text("id").primaryKey(),
    name: encryptedText("items", "name").notNull(),
    memo: encryptedText("items", "memo"),
  })

  it("SQL の型は text で、列の名前を持つ", () => {
    expect(table.name.getSQLType()).toBe("text")
    expect(table.name.name).toBe("name")
    expect(table.name.notNull).toBe(true)
  })

  it("書き込みと読み出しで暗号化・復号する（AAD は列ごと）", () => {
    const stored = table.memo.mapToDriverValue("低脂肪") as string
    expect(isEnvelope(stored)).toBe(true)
    expect(table.memo.mapFromDriverValue(stored)).toBe("低脂肪")
    expect(() => table.name.mapFromDriverValue(stored)).toThrow(EncryptedValueError)
  })

  it("encryptedColumnInfo は暗号化する列だけテーブルと列の名前を返す", () => {
    expect(encryptedColumnInfo(table.memo)).toEqual({ table: "items", column: "memo" })
    expect(encryptedColumnInfo(table.id)).toBeNull()
  })
})

describe("移行の間だけ平文も読む列（acceptPlaintext。#306）", () => {
  const table = pgTable("otp_events", {
    ip: encryptedText("otp_events", "ip", { acceptPlaintext: true }),
    strict: encryptedText("otp_events", "strict"),
  })

  it.each(["203.0.113.5", "", "s1.", "s1.1.abc", `s2.1.${"A".repeat(40)}`])(
    "暗号文の形でない値（%s）はそのまま返す",
    (value) => {
      expect(table.ip.mapFromDriverValue(value)).toBe(value)
    }
  )

  it("書き込みはいつも暗号化し、読むと元に戻る（空文字も）", () => {
    for (const value of ["203.0.113.5", "", `s1.1.${"A".repeat(38)}`]) {
      const stored = table.ip.mapToDriverValue(value) as string
      expect(isEnvelope(stored)).toBe(true)
      expect(table.ip.mapFromDriverValue(stored)).toBe(value)
    }
  })

  it("暗号文の形で復号できない値（鍵の版がない・別の列の暗号文）は例外にする", () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const other = table.strict.mapToDriverValue("203.0.113.5") as string
    for (const value of [`s1.1.${"A".repeat(40)}`, `s1.9.${"A".repeat(40)}`, other]) {
      expect(() => table.ip.mapFromDriverValue(value)).toThrow(EncryptedValueError)
    }
  })

  it("鍵の設定がおかしければ、平文でも読まない", () => {
    setEnv({ FIELD_ENCRYPTION_ACTIVE_KEY: "2" })
    expect(() => table.ip.mapFromDriverValue("203.0.113.5")).toThrow(FieldEncryptionConfigError)
  })

  it("付けていない列は、平文を断る", () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    expect(() => table.strict.mapFromDriverValue("203.0.113.5")).toThrow(EncryptedValueError)
  })

  it("書き戻しの対象に入る（encryptedColumnInfo が列を返す）", () => {
    expect(encryptedColumnInfo(table.ip)).toEqual({ table: "otp_events", column: "ip" })
  })
})
