import { afterEach, describe, expect, it, vi } from "vitest"
import {
  LAST_KNOWN_USER_KEY,
  clearLastKnownUser,
  isValidUserId,
  readLastKnownUser,
  readOfflineUser,
  saveLastKnownUser,
} from "../lastKnownUser"

/**
 * lastKnownUser の改ざん・境界（#62 O9 段階 1）。id は DB 名・Web Lock 名に使うので、形が崩れた値は通さない
 */
const NOW = 1_800_000_000_000
const UUID = "3f2b8c1e-9a4d-4e6b-8f1a-2c3d4e5f6a7b"
const OTHER = "11111111-2222-3333-4444-555555555555"

afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})

const put = (value: unknown) => localStorage.setItem(LAST_KNOWN_USER_KEY, typeof value === "string" ? value : JSON.stringify(value))
const record = (over: Record<string, unknown> = {}) => ({ id: UUID, name: "n", email: "e@example.com", verifiedAt: NOW, ...over })

describe("lastKnownUser の id の改ざん", () => {
  it.each([
    ["末尾の改行", `${UUID}\n`],
    ["先頭の改行", `\n${UUID}`],
    ["NUL 文字", `${UUID}\u0000`],
    ["全角の数字", "１２３"],
    ["パスの区切り", "../../etc"],
    ["バックスラッシュ", "a\\b"],
    ["ドット", "a.b"],
    ["コロン（DB 名・Lock 名の区切りに使われうる）", "user:1"],
    ["空白", " "],
    ["絵文字", "a😀"],
    ["配列", ["a"]],
    ["オブジェクト", { toString: () => "a" }],
    ["数値", 1],
    ["null", null],
    ["真偽値", true],
  ])("形の合わない id（%s）は読まずに消す", (_label, id) => {
    put(record({ id }))
    expect(readLastKnownUser(NOW)).toBeNull()
    expect(readOfflineUser(NOW)).toBeNull()
    expect(localStorage.getItem(LAST_KNOWN_USER_KEY)).toBeNull()
  })

  it("64 文字ちょうどは受け付け、65 文字は消す", () => {
    put(record({ id: "a".repeat(64) }))
    expect(readLastKnownUser(NOW)?.id).toBe("a".repeat(64))
    put(record({ id: "a".repeat(65) }))
    expect(readLastKnownUser(NOW)).toBeNull()
  })

  it("isValidUserId は正規表現の lastIndex に左右されない（同じ値を何度でも同じ結果にする）", () => {
    for (let i = 0; i < 5; i++) {
      expect(isValidUserId(UUID)).toBe(true)
      expect(isValidUserId(`${UUID}\n`)).toBe(false)
    }
  })

  it("保存でも、形の合わない id は書かない", () => {
    expect(saveLastKnownUser({ id: `${UUID}\n`, name: "n", email: "e" }, NOW)).toBe(false)
    expect(saveLastKnownUser({ id: "../x", name: "n", email: "e" }, NOW)).toBe(false)
    expect(localStorage.getItem(LAST_KNOWN_USER_KEY)).toBeNull()
  })
})

describe("lastKnownUser の形の境界", () => {
  it("name 200 文字・email 320 文字ちょうどは受け付け、1 文字超えは消す", () => {
    put(record({ name: "x".repeat(200), email: "y".repeat(320) }))
    expect(readLastKnownUser(NOW)).not.toBeNull()
    put(record({ name: "x".repeat(201) }))
    expect(readLastKnownUser(NOW)).toBeNull()
    put(record({ email: "y".repeat(321) }))
    expect(readLastKnownUser(NOW)).toBeNull()
  })

  it("verifiedAt は 5 分ちょうど先までは受け付け、1ms 超えは消す", () => {
    put(record({ verifiedAt: NOW + 5 * 60_000 }))
    expect(readLastKnownUser(NOW)).not.toBeNull()
    put(record({ verifiedAt: NOW + 5 * 60_000 + 1 }))
    expect(readLastKnownUser(NOW)).toBeNull()
  })

  it.each([
    ["負の値", -1],
    ["Infinity になる指数", "1e999"],
    ["null", null],
    ["配列", [NOW]],
    ["オブジェクト", { v: NOW }],
    ["真偽値", true],
  ])("verifiedAt が %s なら消す", (_label, verifiedAt) => {
    const raw = verifiedAt === "1e999" ? `{"id":"${UUID}","name":"n","email":"e","verifiedAt":1e999}` : JSON.stringify(record({ verifiedAt }))
    put(raw)
    expect(readLastKnownUser(NOW)).toBeNull()
    expect(localStorage.getItem(LAST_KNOWN_USER_KEY)).toBeNull()
  })

  it("余計な項目（avatar・token・__proto__）は読み出しに出さず、Object.prototype も汚さない", () => {
    put(
      `{"id":"${UUID}","name":"n","email":"e","verifiedAt":${NOW},"avatarUrl":"https://x","token":"secret","__proto__":{"polluted":true},"constructor":{"prototype":{"polluted2":true}}}`
    )
    const user = readLastKnownUser(NOW)
    expect(user).toEqual({ id: UUID, name: "n", email: "e", verifiedAt: NOW })
    expect(Object.keys(user!).sort()).toEqual(["email", "id", "name", "verifiedAt"])
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(({} as Record<string, unknown>).polluted2).toBeUndefined()
  })

  it.each([["文字列"], ["123"], ["true"], ["[]"], [""], ["undefined"]])("JSON として読めても形が違う値（%s）は消す", (raw) => {
    put(raw)
    expect(readLastKnownUser(NOW)).toBeNull()
    expect(localStorage.getItem(LAST_KNOWN_USER_KEY)).toBeNull()
  })

  it("30 日ちょうど（含む）は offline に使え、1ms 超えは使わないが消さない。verifiedAt が 0 でも例外にならない", () => {
    put(record({ verifiedAt: 0 }))
    expect(readOfflineUser(30 * 24 * 60 * 60 * 1000)?.id).toBe(UUID)
    expect(readOfflineUser(30 * 24 * 60 * 60 * 1000 + 1)).toBeNull()
    expect(localStorage.getItem(LAST_KNOWN_USER_KEY)).not.toBeNull()
  })

  it("name と email は空文字でも保存できる（Better Auth の name が空のとき）", () => {
    expect(saveLastKnownUser({ id: UUID, name: "", email: "" }, NOW)).toBe(true)
    expect(readLastKnownUser(NOW)).toMatchObject({ id: UUID, name: "", email: "" })
  })
})

describe("ストレージの失敗", () => {
  it("getItem が例外でも読み出しは null（例外にしない）", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError")
    })
    expect(readLastKnownUser(NOW)).toBeNull()
    expect(readOfflineUser(NOW)).toBeNull()
  })

  it("setItem が例外（容量超過）でも保存は false を返し、例外にしない", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError")
    })
    expect(saveLastKnownUser({ id: UUID, name: "n", email: "e" }, NOW)).toBe(false)
  })

  it("removeItem が例外でも clear は例外にしない", () => {
    put(record())
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("x")
    })
    expect(() => clearLastKnownUser()).not.toThrow()
    expect(() => clearLastKnownUser(UUID)).not.toThrow()
  })
})

describe("clearLastKnownUser(userId)", () => {
  it("別のユーザーの記録は消さない。同じ ID のときと、記録がないときは例外にならない", () => {
    put(record({ id: OTHER }))
    clearLastKnownUser(UUID)
    expect(readLastKnownUser(NOW)?.id).toBe(OTHER)
    clearLastKnownUser(OTHER)
    expect(localStorage.getItem(LAST_KNOWN_USER_KEY)).toBeNull()
    expect(() => clearLastKnownUser(UUID)).not.toThrow()
  })
})

describe("形の合わない保存で前のユーザーが残らない", () => {
  it("別のユーザー B の保存が形で断られたとき、前のユーザー A の記録を残さない（offline で B が A として出ないように）", () => {
    saveLastKnownUser({ id: UUID, name: "A", email: "a@example.com" }, NOW)
    // B（name が 201 文字）の保存は断られる
    expect(saveLastKnownUser({ id: OTHER, name: "x".repeat(201), email: "b@example.com" }, NOW + 1000)).toBe(false)
    // A の記録がそのまま残ると、B の端末が offline で A のユーザーとして開く
    expect(readLastKnownUser(NOW + 1000)?.id).not.toBe(UUID)
  })
})
