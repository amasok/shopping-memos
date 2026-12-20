import { afterEach, describe, expect, it } from "vitest"
import {
  LAST_KNOWN_USER_KEY,
  OFFLINE_SESSION_MAX_AGE_MS,
  clearLastKnownUser,
  isValidUserId,
  readLastKnownUser,
  readOfflineUser,
  saveLastKnownUser,
} from "../lastKnownUser"

const NOW = 1_800_000_000_000
const UUID = "3f2b8c1e-9a4d-4e6b-8f1a-2c3d4e5f6a7b"

afterEach(() => localStorage.clear())

describe("lastKnownUser（#62 O9 の D1）", () => {
  it("ログインを確かめると id・name・email と verifiedAt だけを保存する", () => {
    const extra = { id: UUID, name: "花子", email: "a@example.com", avatarUrl: "https://x/y.png", token: "secret" }
    expect(saveLastKnownUser(extra, NOW)).toBe(true)
    expect(JSON.parse(localStorage.getItem(LAST_KNOWN_USER_KEY)!)).toEqual({
      id: UUID,
      name: "花子",
      email: "a@example.com",
      verifiedAt: NOW,
    })
    expect(readLastKnownUser(NOW)).toEqual({ id: UUID, name: "花子", email: "a@example.com", verifiedAt: NOW })
  })

  it.each([
    ["空", ""],
    ["65 文字", "a".repeat(65)],
    ["スラッシュ", "../x"],
    ["空白", "a b"],
    ["日本語", "ユーザー"],
  ])("形の合わない ID（%s）は保存しない", (_label, id) => {
    expect(saveLastKnownUser({ id, name: "n", email: "e" }, NOW)).toBe(false)
    expect(localStorage.getItem(LAST_KNOWN_USER_KEY)).toBeNull()
  })

  it("ID は 1〜64 文字の英数字と - _ を受け付ける", () => {
    expect(isValidUserId("a")).toBe(true)
    expect(isValidUserId("A_b-9".padEnd(64, "x"))).toBe(true)
    expect(isValidUserId(UUID)).toBe(true)
    expect(isValidUserId(123)).toBe(false)
  })

  it.each([
    ["JSON でない", "{"],
    ["配列", JSON.stringify([UUID])],
    ["null", "null"],
    ["ID の形が違う", JSON.stringify({ id: "a/b", name: "n", email: "e", verifiedAt: NOW })],
    ["name が文字列でない", JSON.stringify({ id: UUID, name: 1, email: "e", verifiedAt: NOW })],
    ["name が長すぎる", JSON.stringify({ id: UUID, name: "x".repeat(201), email: "e", verifiedAt: NOW })],
    ["email が長すぎる", JSON.stringify({ id: UUID, name: "n", email: "x".repeat(321), verifiedAt: NOW })],
    ["verifiedAt がない（古い形）", JSON.stringify({ id: UUID, name: "n", email: "e" })],
    ["verifiedAt が文字列", JSON.stringify({ id: UUID, name: "n", email: "e", verifiedAt: String(NOW) })],
    ["verifiedAt が 5 分を超えて先", JSON.stringify({ id: UUID, name: "n", email: "e", verifiedAt: NOW + 5 * 60_000 + 1 })],
  ])("形の合わない lastKnownUser（%s）は使わずに消す", (_label, raw) => {
    localStorage.setItem(LAST_KNOWN_USER_KEY, raw)
    expect(readLastKnownUser(NOW)).toBeNull()
    expect(localStorage.getItem(LAST_KNOWN_USER_KEY)).toBeNull()
  })

  it("30 日以内なら offline に使え、30 日を過ぎたら使わないが消さない", () => {
    saveLastKnownUser({ id: UUID, name: "n", email: "e" }, NOW)
    expect(readOfflineUser(NOW + OFFLINE_SESSION_MAX_AGE_MS)?.id).toBe(UUID)
    expect(readOfflineUser(NOW + OFFLINE_SESSION_MAX_AGE_MS + 1)).toBeNull()
    expect(readLastKnownUser(NOW + OFFLINE_SESSION_MAX_AGE_MS + 1)?.id).toBe(UUID)
  })

  it("clearLastKnownUser は ID を渡すと一致するときだけ消す", () => {
    saveLastKnownUser({ id: UUID, name: "n", email: "e" }, NOW)
    clearLastKnownUser("other-id")
    expect(localStorage.getItem(LAST_KNOWN_USER_KEY)).not.toBeNull()
    clearLastKnownUser(UUID)
    expect(localStorage.getItem(LAST_KNOWN_USER_KEY)).toBeNull()
  })

  it("clearLastKnownUser は ID なしならいつでも消し、壊れた値は ID 付きでも消す", () => {
    saveLastKnownUser({ id: UUID, name: "n", email: "e" }, NOW)
    clearLastKnownUser()
    expect(localStorage.getItem(LAST_KNOWN_USER_KEY)).toBeNull()
    localStorage.setItem(LAST_KNOWN_USER_KEY, "{")
    clearLastKnownUser(UUID)
    expect(localStorage.getItem(LAST_KNOWN_USER_KEY)).toBeNull()
  })
})
