import { createHmac } from "node:crypto"
import { describe, expect, it } from "vitest"
import type { SQL } from "drizzle-orm"
import { PgDialect } from "drizzle-orm/pg-core"
import {
  DEV_EMAIL_LOOKUP_KEY,
  EmailLookupConfigError,
  emailLookupHash,
  findUserIdByEmail,
  resolveEmailLookupKey,
} from "../emailLookup"

/** 本番用に見える鍵（印を含まない 32 バイト） */
const PROD_KEY = Buffer.alloc(32, 7).toString("base64")
const TEST_KEY = Buffer.from("test-only-email-lookup-key-00000").toString("base64")

describe("resolveEmailLookupKey", () => {
  it("base64 の 32 バイトの鍵を読む", () => {
    expect(resolveEmailLookupKey({ EMAIL_LOOKUP_KEY: PROD_KEY })).toEqual(Buffer.alloc(32, 7))
  })

  it("ローカルの開発で空なら開発用の鍵を使う", () => {
    expect(resolveEmailLookupKey({}).toString("base64")).toBe(DEV_EMAIL_LOOKUP_KEY)
    expect(resolveEmailLookupKey({ EMAIL_LOOKUP_KEY: "  " }).toString("base64")).toBe(DEV_EMAIL_LOOKUP_KEY)
  })

  it.each([
    [{ VERCEL_ENV: "production" }],
    [{ VERCEL_ENV: "preview" }],
    [{ NODE_ENV: "production" }],
  ])("本番・Vercel で空なら断る（%o）", (env) => {
    expect(() => resolveEmailLookupKey(env)).toThrow(EmailLookupConfigError)
    expect(() => resolveEmailLookupKey(env)).toThrow("EMAIL_LOOKUP_KEY")
  })

  it.each(["abc", Buffer.alloc(31).toString("base64"), Buffer.alloc(33).toString("base64"), "!!!!", `${PROD_KEY}x`])(
    "32 バイトの base64 でなければ断り、値を文言に出さない（%s）",
    (value) => {
      let error: unknown
      try {
        resolveEmailLookupKey({ EMAIL_LOOKUP_KEY: value })
      } catch (e) {
        error = e
      }
      expect(error).toBeInstanceOf(EmailLookupConfigError)
      expect((error as Error).message).not.toContain(value)
    }
  )

  it.each(["production", "preview"])("Vercel の %s ではテスト用・開発用の鍵を断る", (VERCEL_ENV) => {
    expect(() => resolveEmailLookupKey({ VERCEL_ENV, EMAIL_LOOKUP_KEY: TEST_KEY })).toThrow(EmailLookupConfigError)
    expect(() => resolveEmailLookupKey({ VERCEL_ENV, EMAIL_LOOKUP_KEY: DEV_EMAIL_LOOKUP_KEY })).toThrow(
      EmailLookupConfigError
    )
    expect(resolveEmailLookupKey({ VERCEL_ENV, EMAIL_LOOKUP_KEY: PROD_KEY })).toEqual(Buffer.alloc(32, 7))
  })

  it("OTP_EVENT_HMAC_KEY と同じ値は断る（otp_events と users を突き合わせられないように）", () => {
    expect(() => resolveEmailLookupKey({ EMAIL_LOOKUP_KEY: PROD_KEY, OTP_EVENT_HMAC_KEY: PROD_KEY })).toThrow(
      EmailLookupConfigError
    )
  })
})

describe("emailLookupHash", () => {
  const key = Buffer.alloc(32, 7)

  it("正規化したアドレスの HMAC-SHA256 を base64url で返す", () => {
    const expected = createHmac("sha256", key).update("taro@example.com").digest("base64url")
    expect(emailLookupHash("taro@example.com", key)).toBe(expected)
  })

  it("大文字・前後の空白・全角があっても同じ値になる", () => {
    const base = emailLookupHash("taro@example.com", key)
    expect(emailLookupHash("  Taro@Example.COM ", key)).toBe(base)
    expect(emailLookupHash("ｔａｒｏ@example.com", key)).toBe(base)
  })

  it("鍵が違えば違う値になる", () => {
    expect(emailLookupHash("taro@example.com", key)).not.toBe(emailLookupHash("taro@example.com", Buffer.alloc(32, 8)))
  })

  it("正規化できないアドレスは null", () => {
    expect(emailLookupHash("not-an-email", key)).toBeNull()
    expect(emailLookupHash("", key)).toBeNull()
  })
})

describe("findUserIdByEmail", () => {
  /** execute に渡された SQL の文とパラメータを記録する */
  function fakeExecutor(rows: { id: string }[]) {
    const queries: { sql: string; params: unknown[] }[] = []
    const executor = {
      async execute(query: SQL) {
        const built = new PgDialect().sqlToQuery(query)
        queries.push({ sql: built.sql, params: built.params })
        return rows
      },
    }
    return { executor, queries }
  }

  it("正規化したアドレスの HMAC だけで引き、平文の email とは比べない（値はプレースホルダで渡す）", async () => {
    const { executor, queries } = fakeExecutor([{ id: "u1" }])
    expect(await findUserIdByEmail(executor, " Taro@Example.com")).toBe("u1")
    expect(queries).toHaveLength(1)
    const [q] = queries
    expect(q.sql).toMatch(/"?email_hash"?\s*=\s*\$1/)
    expect(q.sql).not.toMatch(/"email"/)
    expect(q.sql).not.toMatch(/\bOR\b/i)
    expect(q.sql).not.toMatch(/IS NULL/i)
    expect(q.params).toEqual([emailLookupHash("taro@example.com")])
    expect(q.sql).not.toContain("taro@example.com")
    expect(q.params).not.toContain("taro@example.com")
  })

  it("見つからなければ null", async () => {
    const { executor } = fakeExecutor([])
    expect(await findUserIdByEmail(executor, "taro@example.com")).toBeNull()
  })

  it("正規化できないアドレスは DB を引かずに null", async () => {
    const { executor, queries } = fakeExecutor([{ id: "u1" }])
    expect(await findUserIdByEmail(executor, "not-an-email")).toBeNull()
    expect(queries).toHaveLength(0)
  })
})
