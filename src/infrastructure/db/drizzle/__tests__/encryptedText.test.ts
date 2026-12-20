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
  setEnv({ FIELD_ENCRYPTION_KEYS: `1:${k1}`, FIELD_ENCRYPTION_ACTIVE_KEY: "1", FIELD_ENCRYPTION_WRITE: "on" })
})

afterEach(() => {
  setEnv(saved)
  vi.restoreAllMocks()
})

const ring = () => resolveFieldKeyring(process.env)

describe("書き込み", () => {
  it("書き込みの暗号化が有効なら暗号化する", () => {
    const stored = encodeEncryptedValue("牛乳", INFO)
    expect(isEnvelope(stored)).toBe(true)
    expect(stored).not.toContain("牛乳")
    expect(decryptField(stored, AAD, ring())).toBe("牛乳")
  })

  it("書き込みの暗号化が無効なら平文で保存する", () => {
    setEnv({ FIELD_ENCRYPTION_WRITE: "off" })
    expect(encodeEncryptedValue("牛乳", INFO)).toBe("牛乳")
    setEnv({ FIELD_ENCRYPTION_WRITE: undefined })
    expect(encodeEncryptedValue("牛乳", INFO)).toBe("牛乳")
  })

  it("書き込みの暗号化が無効でも暗号文の形の入力は暗号化して保存する", () => {
    setEnv({ FIELD_ENCRYPTION_WRITE: "off" })
    const input = `s1.1.${"A".repeat(38)}`
    const stored = encodeEncryptedValue(input, INFO)
    expect(stored).not.toBe(input)
    expect(isEnvelope(stored)).toBe(true)
    // 読むと入力した文字列のまま返る（1 段だけの暗号化）
    expect(decodeEncryptedValue(stored, INFO)).toBe(input)
  })

  it("鍵の設定がおかしいと、書き込みの暗号化が有効でも無効でも書き込みを断る", () => {
    for (const write of ["on", "off"]) {
      setEnv({ FIELD_ENCRYPTION_WRITE: write, FIELD_ENCRYPTION_ACTIVE_KEY: "2" })
      expect(() => encodeEncryptedValue("牛乳", INFO)).toThrow(FieldEncryptionConfigError)
    }
  })
})

describe("読み出し（移行の間）", () => {
  it("暗号文を復号して返す", () => {
    const stored = encryptField("卵", AAD, ring())
    expect(decodeEncryptedValue(stored, INFO)).toBe("卵")
  })

  it("移行の間は平文と暗号文が混ざっていても読める", () => {
    const values = ["牛乳", encryptField("卵", AAD, ring())]
    expect(values.map((v) => decodeEncryptedValue(v, INFO))).toEqual(["牛乳", "卵"])
  })

  it("移行の間は s1. で始まる平文の名前もそのまま読める", () => {
    expect(decodeEncryptedValue("s1.2", INFO)).toBe("s1.2")
    expect(decodeEncryptedValue("s1.1.abc", INFO)).toBe("s1.1.abc")
  })

  it("鍵の版のない暗号文は移行の間もエラーになり、値を返さず、ログには列の名前だけを出す", () => {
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

  it("同じ列の復号の失敗のログは 1 分に 1 回にまとめる", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const bad = `s1.1.${"A".repeat(40)}`
    const info = { table: "items", column: "throttle_check" }
    expect(() => decodeEncryptedValue(bad, info)).toThrow(EncryptedValueError)
    expect(() => decodeEncryptedValue(bad, info)).toThrow(EncryptedValueError)
    expect(error).toHaveBeenCalledTimes(1)
  })

  it("鍵の設定がおかしいと、平文の値でも読み出しを断る", () => {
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
