import { describe, expect, it } from "vitest"
import {
  DEV_EMAIL_LOOKUP_KEY,
  EmailLookupConfigError,
  currentEmailLookupKey,
  emailLookupHash,
  resolveEmailLookupKey,
} from "../emailLookup"

/** EMAIL_LOOKUP_KEY の確かめ（design D2）を壊しにいく側（#297 段階 2） */

const PROD_KEY = Buffer.alloc(32, 7).toString("base64")
const OTHER_KEY = Buffer.alloc(32, 9).toString("base64")

function errorOf(env: Record<string, string | undefined>): Error {
  try {
    resolveEmailLookupKey(env)
  } catch (e) {
    return e as Error
  }
  throw new Error("エラーにならなかった")
}

describe("resolveEmailLookupKey の攻撃", () => {
  it.each([
    ["ダミーの鍵（テスト用）", Buffer.from("test-only-email-lookup-key-00000").toString("base64")],
    ["ダミーの鍵（CI 用）", Buffer.from("e2e-ci-only-email-lookup-key-00").toString("base64")],
    ["ダミーの鍵（ローカル E2E 用）", Buffer.from("e2e-local-email-lookup-key-0000").toString("base64")],
    ["ダミーの鍵（not-for-production）", Buffer.from("not-for-production-email-key-000").toString("base64")],
    ["開発用の鍵", DEV_EMAIL_LOOKUP_KEY],
    ["大文字の印", Buffer.from("TEST-ONLY-email-lookup-key-00000").toString("base64")],
  ])("Vercel の production・preview で%sは断り、値を文言に出さない", (_n, key) => {
    for (const VERCEL_ENV of ["production", "preview"]) {
      const e = errorOf({ VERCEL_ENV, EMAIL_LOOKUP_KEY: key })
      expect(e).toBeInstanceOf(EmailLookupConfigError)
      expect(e.message).not.toContain(key)
      expect(e.message).not.toContain(Buffer.from(key, "base64").toString("latin1"))
    }
  })

  it("Vercel の development ではダミーの鍵を通す", () => {
    const key = Buffer.from("test-only-email-lookup-key-00000").toString("base64")
    expect(resolveEmailLookupKey({ VERCEL_ENV: "development", EMAIL_LOOKUP_KEY: key })).toHaveLength(32)
  })

  it("OTP_EVENT_HMAC_KEY と同じ値は、前後に空白があっても断る", () => {
    expect(() => resolveEmailLookupKey({ EMAIL_LOOKUP_KEY: ` ${PROD_KEY}\n`, OTP_EVENT_HMAC_KEY: PROD_KEY })).toThrow(
      EmailLookupConfigError
    )
    expect(() => resolveEmailLookupKey({ EMAIL_LOOKUP_KEY: PROD_KEY, OTP_EVENT_HMAC_KEY: ` ${PROD_KEY} ` })).toThrow(
      EmailLookupConfigError
    )
  })

  it("OTP_EVENT_HMAC_KEY が別の値なら通る", () => {
    expect(resolveEmailLookupKey({ EMAIL_LOOKUP_KEY: PROD_KEY, OTP_EVENT_HMAC_KEY: OTHER_KEY })).toHaveLength(32)
  })

  it("開発用の鍵が OTP_EVENT_HMAC_KEY と同じ値でも断る（空のままの開発で鍵が重ならない）", () => {
    expect(() => resolveEmailLookupKey({ OTP_EVENT_HMAC_KEY: DEV_EMAIL_LOOKUP_KEY })).toThrow(EmailLookupConfigError)
  })

  it.each([
    ["31 バイト", Buffer.alloc(31, 7).toString("base64")],
    ["33 バイト", Buffer.alloc(33, 7).toString("base64")],
    ["空白だけ以外の非 base64", "あいうえお"],
    ["base64url（- と _）", Buffer.alloc(32, 0xfb).toString("base64url")],
    ["パディングの欠けた base64", PROD_KEY.replace(/=+$/, "")],
    ["途中に空白", `${PROD_KEY.slice(0, 10)} ${PROD_KEY.slice(10)}`],
    ["途中に改行", `${PROD_KEY.slice(0, 10)}\n${PROD_KEY.slice(10)}`],
    ["32 文字の文字列（base64 でない記号入り）", "0123456789abcdef0123456789abcdef!!"],
    ["hex 64 文字（バイト列は 32 だが base64 としては 48 バイト）", "07".repeat(32)],
    ["0 バイトの鍵", ""],
  ])("%s は、本番相当でも開発でも断り、値を文言に出さない", (_n, value) => {
    // 空文字は「未設定」扱いで開発用の鍵になるので、本番の側だけ見る
    for (const env of [{ VERCEL_ENV: "production" }, { NODE_ENV: "production" }, { VERCEL_ENV: "preview" }]) {
      const e = errorOf({ ...env, EMAIL_LOOKUP_KEY: value })
      expect(e).toBeInstanceOf(EmailLookupConfigError)
      if (value) expect(e.message).not.toContain(value)
    }
    if (value) {
      const e = errorOf({ EMAIL_LOOKUP_KEY: value })
      expect(e.message).not.toContain(value)
    }
  })

  it("全部ゼロや同じバイトの鍵も、長さが正しければ（弱くても）エラーにはしない", () => {
    // 強さの検査はしていない。仕様どおりかの記録
    expect(resolveEmailLookupKey({ VERCEL_ENV: "production", EMAIL_LOOKUP_KEY: Buffer.alloc(32).toString("base64") })).toHaveLength(32)
  })

  it("本番でキーが空白だけなら、開発用の鍵に落ちずに断る", () => {
    expect(() => resolveEmailLookupKey({ VERCEL_ENV: "production", EMAIL_LOOKUP_KEY: "   " })).toThrow(EmailLookupConfigError)
    expect(() => resolveEmailLookupKey({ NODE_ENV: "production", EMAIL_LOOKUP_KEY: "\n" })).toThrow(EmailLookupConfigError)
  })

  it("本番の文言に OTP_EVENT_HMAC_KEY の値を出さない", () => {
    const e = errorOf({ EMAIL_LOOKUP_KEY: PROD_KEY, OTP_EVENT_HMAC_KEY: PROD_KEY })
    expect(e.message).not.toContain(PROD_KEY)
  })
})

describe("currentEmailLookupKey の cache の攻撃", () => {
  it("環境変数が変わったら確かめ直す（古い鍵や、確かめ済みの印を使い回さない）", () => {
    const a = currentEmailLookupKey({ EMAIL_LOOKUP_KEY: PROD_KEY })
    const b = currentEmailLookupKey({ EMAIL_LOOKUP_KEY: OTHER_KEY })
    expect(a.equals(b)).toBe(false)
    expect(() => currentEmailLookupKey({ EMAIL_LOOKUP_KEY: "bad" })).toThrow(EmailLookupConfigError)
    // 不正な値のあとでも、正しい値は通る
    expect(currentEmailLookupKey({ EMAIL_LOOKUP_KEY: PROD_KEY }).equals(a)).toBe(true)
  })

  it("OTP_EVENT_HMAC_KEY や VERCEL_ENV だけが変わっても確かめ直す", () => {
    expect(currentEmailLookupKey({ EMAIL_LOOKUP_KEY: PROD_KEY })).toHaveLength(32)
    expect(() => currentEmailLookupKey({ EMAIL_LOOKUP_KEY: PROD_KEY, OTP_EVENT_HMAC_KEY: PROD_KEY })).toThrow(
      EmailLookupConfigError
    )
    const dummy = Buffer.from("test-only-email-lookup-key-00000").toString("base64")
    expect(currentEmailLookupKey({ EMAIL_LOOKUP_KEY: dummy })).toHaveLength(32)
    expect(() => currentEmailLookupKey({ EMAIL_LOOKUP_KEY: dummy, VERCEL_ENV: "production" })).toThrow(
      EmailLookupConfigError
    )
  })
})

describe("emailLookupHash の攻撃", () => {
  const key = Buffer.alloc(32, 7)

  it("別のアドレスは別の値（似た文字でも衝突しない）", () => {
    const hashes = new Set(
      ["a@example.com", "b@example.com", "a@example.org", "a+1@example.com", "a.b@example.com", "ab@example.com"].map(
        (e) => emailLookupHash(e, key)
      )
    )
    expect(hashes.size).toBe(6)
  })

  it("出力は base64url（+ / = を含まず、固定長 43 文字）", () => {
    expect(emailLookupHash("taro@example.com", key)).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it.each(["a@b", "a b@example.com", "x@exa\nmple.com", "ｔａｒｏ@例え.jp", "a@@example.com", "@example.com", `${"a".repeat(250)}@example.com`])(
    "正規化できないアドレス %j は null",
    (email) => {
      expect(emailLookupHash(email, key)).toBeNull()
    }
  )

  it("文字列でない入力でも例外にせず null", () => {
    expect(emailLookupHash(undefined as unknown as string, key)).toBeNull()
    expect(emailLookupHash(null as unknown as string, key)).toBeNull()
    expect(emailLookupHash(123 as unknown as string, key)).toBeNull()
  })
})
