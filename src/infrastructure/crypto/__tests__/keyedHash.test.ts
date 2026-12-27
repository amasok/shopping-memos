// @vitest-environment node
import { createHmac } from "node:crypto"
import { describe, expect, it } from "vitest"
import { createKeyedHasher, KEYED_HASH_LABELS, type KeyedHashPurpose } from "../keyedHash"

const SECRET = "test-otp-event-hmac-key-0123456789abcdef"
const PURPOSES = Object.keys(KEYED_HASH_LABELS) as KeyedHashPurpose[]

describe("createKeyedHasher", () => {
  it("用途が違えば HMAC の値も違う（元の鍵をそのまま使った HMAC とも違う）", () => {
    const value = "203.0.113.5"
    const hashes = PURPOSES.map((p) => createKeyedHasher(SECRET, p)(value))
    const direct = createHmac("sha256", SECRET).update(value).digest("base64url")
    expect(PURPOSES).toHaveLength(5)
    expect(new Set([...hashes, direct]).size).toBe(6)
  })

  it("同じ鍵・用途・値なら、作り直しても同じ値になる", () => {
    for (const p of PURPOSES) {
      expect(createKeyedHasher(SECRET, p)("a")).toBe(createKeyedHasher(SECRET, p)("a"))
      expect(createKeyedHasher(SECRET, p)("a")).not.toBe(createKeyedHasher(SECRET, p)("b"))
    }
  })

  it("元の鍵が違えば値も違う", () => {
    expect(createKeyedHasher(SECRET, "otpEventsIp")("a")).not.toBe(createKeyedHasher(`${SECRET}x`, "otpEventsIp")("a"))
  })

  it("値は base64url の 43 文字で、元の値を含まない", () => {
    const hash = createKeyedHasher(SECRET, "authVerificationIdentifier")("sign-in-otp-taro@example.com")
    expect(hash).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(hash).not.toContain("taro")
  })

  // DB に残る値なので、導き方が変わったら気づけるようにする
  it("ラベルと導き方は変わらない", () => {
    expect(KEYED_HASH_LABELS).toEqual({
      otpEventsIp: "shopping-memos:otp-events-ip",
      authVerificationIdentifier: "shopping-memos:auth-verification-identifier",
      rateLimitKey: "shopping-memos:rate-limit-key",
      pushEndpoint: "shopping-memos:push-endpoint",
      emailChangeRecipient: "shopping-memos:email-change-recipient",
    })
    // HKDF（SHA-256・salt なし・32 バイト）と HMAC-SHA256 を別に計算した値
    expect(Object.fromEntries(PURPOSES.map((p) => [p, createKeyedHasher(SECRET, p)("203.0.113.5")]))).toEqual({
      otpEventsIp: "KkQyowCuCAIHvC4Mlbh_veXv4xY7iC8NJAnQh2RykUs",
      authVerificationIdentifier: "RDhRtz5vwWwM_pVU5uvK2eQ-TxdKHZiWSazr55BUIns",
      rateLimitKey: "KaiQT2oArswyauEdnsrlL-yCmGZk1oWGu6gYMgH65w8",
      pushEndpoint: "X_r2KX4-XmfgA75BNLyMukSFMIyWOdbiH2ZxqtBj8FU",
      emailChangeRecipient: "wVy-9-q2gPA469C02dO0EfNgN7BacY9i8m39YxanfSE",
    })
  })

  it("元の鍵が空なら作らない", () => {
    expect(() => createKeyedHasher("", "otpEventsIp")).toThrow()
  })
})
