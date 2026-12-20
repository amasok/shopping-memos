import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { randomBytes } from "node:crypto"
import { decodeEncryptedValue, encodeEncryptedValue, EncryptedValueError } from "../encryptedText"
import { encryptField, fieldAad, isEnvelope } from "@/infrastructure/crypto/fieldCipher"
import { FieldEncryptionConfigError, resolveFieldKeyring } from "@/infrastructure/crypto/keyring"

/** 壊しにいく側のテスト（#297 段階 1）。入力が暗号文の形・鍵の誤設定で平文が書かれない・ログに値が出ない */

const ITEM_NAME = { table: "items", column: "name" }
const ITEM_MEMO = { table: "items", column: "memo" }
const TAG_NAME = { table: "tags", column: "name" }
const NAMES = ["FIELD_ENCRYPTION_KEYS", "FIELD_ENCRYPTION_ACTIVE_KEY", "FIELD_ENCRYPTION_WRITE"] as const
const k1 = randomBytes(32).toString("base64")
const k2 = randomBytes(32).toString("base64")
let saved: Record<string, string | undefined>

function setEnv(values: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

beforeEach(() => {
  saved = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]))
  setEnv({ FIELD_ENCRYPTION_KEYS: `1:${k1},2:${k2}`, FIELD_ENCRYPTION_ACTIVE_KEY: "2", FIELD_ENCRYPTION_WRITE: "on" })
})
afterEach(() => {
  setEnv(saved)
  vi.restoreAllMocks()
})

describe("入力が暗号文の形（WRITE=off でも平文のまま書かない）", () => {
  const validEnvelopeOfOtherColumn = () =>
    encryptField("他人のメモ", fieldAad("items", "memo"), resolveFieldKeyring(process.env))

  it.each(["on", "off", undefined])("FIELD_ENCRYPTION_WRITE=%s: 本物の暗号文を入力にしても、保存される値は別の暗号文で、読むと入力の文字列に戻る", (write) => {
    setEnv({ FIELD_ENCRYPTION_WRITE: write })
    const input = validEnvelopeOfOtherColumn()
    const stored = encodeEncryptedValue(input, ITEM_NAME)
    expect(stored).not.toBe(input)
    expect(isEnvelope(stored)).toBe(true)
    // 入力を「復号した結果」（他人のメモの平文）にはならない
    expect(decodeEncryptedValue(stored, ITEM_NAME)).toBe(input)
    expect(decodeEncryptedValue(stored, ITEM_NAME)).not.toBe("他人のメモ")
  })

  it("暗号文の形の入力を何重にも包んでも、1 回読むごとに 1 枚だけ外れて壊れない", () => {
    setEnv({ FIELD_ENCRYPTION_WRITE: "off" })
    let value = validEnvelopeOfOtherColumn()
    const layers = [value]
    for (let i = 0; i < 5; i++) {
      value = encodeEncryptedValue(value, ITEM_MEMO)
      layers.push(value)
    }
    for (let i = layers.length - 1; i > 0; i--) {
      expect(decodeEncryptedValue(layers[i], ITEM_MEMO)).toBe(layers[i - 1])
    }
  })

  it("本物の暗号文を別の列にそのまま移した（DB を書き換えた）値は、読むとエラーで平文を返さない", () => {
    const stored = encodeEncryptedValue("牛乳", ITEM_NAME)
    for (const other of [ITEM_MEMO, TAG_NAME]) {
      expect(() => decodeEncryptedValue(stored, other)).toThrow(EncryptedValueError)
    }
  })

  it("1 文字書き換えた暗号文を読むとエラーで、平文の形でも返さない", () => {
    const stored = encodeEncryptedValue("牛乳", ITEM_NAME)
    const chars = stored.split("")
    const i = stored.length - 5
    chars[i] = chars[i] === "A" ? "B" : "A"
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    expect(() => decodeEncryptedValue(chars.join(""), ITEM_NAME)).toThrow(EncryptedValueError)
    log.mockRestore()
  })

  it("版のない暗号文（s1.<本体> や s1..<本体>）は暗号文とみなさず、平文として返す（移行の間の平文の名前）", () => {
    const body = randomBytes(40).toString("base64url")
    for (const plain of [`s1.${body}`, `s1..${body}`, `s1.x.${body}`, `s2.1.${body}`]) {
      expect(decodeEncryptedValue(plain, ITEM_NAME)).toBe(plain)
      // 書き込みの暗号化が有効なら暗号化され、読むと元に戻る
      expect(decodeEncryptedValue(encodeEncryptedValue(plain, ITEM_NAME), ITEM_NAME)).toBe(plain)
    }
  })
})

describe("鍵の誤設定で平文が書かれない・読まれない", () => {
  const bad: Array<[string, Record<string, string | undefined>]> = [
    ["有効な版が鍵にない", { FIELD_ENCRYPTION_ACTIVE_KEY: "3" }],
    ["鍵が空", { FIELD_ENCRYPTION_KEYS: "" }],
    ["鍵が壊れている", { FIELD_ENCRYPTION_KEYS: "1:@@@@" }],
    ["有効な版が空", { FIELD_ENCRYPTION_ACTIVE_KEY: "" }],
    ["WRITE が不正（ON）", { FIELD_ENCRYPTION_WRITE: "ON" }],
  ]
  // 鍵が空・有効な版が空のときは、テストでは NODE_ENV=test なので開発用の鍵になる。本番相当にして試す
  const production = { NODE_ENV: "production" }

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it.each(bad)("%s: 書き込みも読み出し（平文の値でも）も例外にする", (_label, env) => {
    vi.stubEnv("NODE_ENV", production.NODE_ENV)
    setEnv(env)
    for (const write of ["on", "off"]) {
      if (!("FIELD_ENCRYPTION_WRITE" in env)) setEnv({ FIELD_ENCRYPTION_WRITE: write })
      expect(() => encodeEncryptedValue("牛乳", ITEM_NAME)).toThrow(FieldEncryptionConfigError)
      expect(() => decodeEncryptedValue("牛乳", ITEM_NAME)).toThrow(FieldEncryptionConfigError)
    }
  })

  it("鍵の誤設定の例外の文言に、鍵・書こうとした値が入らない", () => {
    setEnv({ FIELD_ENCRYPTION_ACTIVE_KEY: "3" })
    let caught: unknown
    try {
      encodeEncryptedValue("秘密のメモ-QQQ", ITEM_NAME)
    } catch (e) {
      caught = e
    }
    const text = String((caught as Error).message) + String((caught as Error).stack)
    for (const secret of ["秘密のメモ-QQQ", k1, k2]) expect(text).not.toContain(secret)
  })
})

describe("読み出しの失敗のログ", () => {
  it("復号できない値を何度読んでもログには列の名前だけが出て、暗号文も平文も出ない（同じ列は 1 分に 1 回）", () => {
    vi.useFakeTimers()
    // 前のテストが同じ列のログを出した時刻（実時間）から 1 分以上離す
    vi.setSystemTime(Date.now() + 3_600_000)
    try {
      const log = vi.spyOn(console, "error").mockImplementation(() => {})
      const stored = encodeEncryptedValue("秘密のメモ-QQQ", ITEM_NAME)
      for (let i = 0; i < 20; i++) {
        expect(() => decodeEncryptedValue(stored, ITEM_MEMO)).toThrow(EncryptedValueError)
      }
      expect(log.mock.calls.length).toBeLessThanOrEqual(1)
      const text = log.mock.calls.flat().join(" ")
      for (const secret of [stored, "秘密のメモ-QQQ", k1, k2]) expect(text).not.toContain(secret)
      expect(text).toContain("items.memo")
      // 1 分たてばまた 1 回出る
      vi.advanceTimersByTime(61_000)
      expect(() => decodeEncryptedValue(stored, ITEM_MEMO)).toThrow(EncryptedValueError)
      expect(log.mock.calls.length).toBeLessThanOrEqual(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("EncryptedValueError は暗号文を持たない（message・name・プロパティ）", () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const stored = encodeEncryptedValue("牛乳", ITEM_NAME)
    let caught: unknown
    try {
      decodeEncryptedValue(stored, ITEM_MEMO)
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(EncryptedValueError)
    const dump = JSON.stringify(caught, Object.getOwnPropertyNames(caught as object))
    expect(dump).not.toContain(stored)
    expect(dump).not.toContain(stored.split(".")[2])
  })
})
