// @vitest-environment node
import { afterEach, describe, it, expect, vi } from "vitest"
import { assertAuthEnvAtStartup } from "../startup"
import { AuthConfigError } from "../env"
import { EmailConfigError } from "../email/env"
import { FieldEncryptionConfigError } from "@/infrastructure/crypto/keyring"
import { EmailLookupConfigError } from "@/infrastructure/crypto/emailLookup"
import { register } from "@/instrumentation"

const PROD_AUTH_ENV = {
  VERCEL_ENV: "production",
  BETTER_AUTH_SECRET: "s".repeat(32),
  BETTER_AUTH_URL: "https://list.kounoco.net",
  OTP_EVENT_HMAC_KEY: "h".repeat(32),
  TURNSTILE_SECRET_KEY: "0x4AAAAAAA-real-secret",
  NEXT_PUBLIC_TURNSTILE_SITE_KEY: "0x4AAAAAAA-real-site",
  TURNSTILE_CHALLENGE_SECRET_KEY: "0x4AAAAAAA-real-challenge-secret",
  NEXT_PUBLIC_TURNSTILE_CHALLENGE_SITE_KEY: "0x4AAAAAAA-real-challenge-site",
}

describe("起動時の環境変数の確認（#61 A3a 0.3）", () => {
  afterEach(() => vi.unstubAllEnvs())

  it("本番で認証の環境変数が欠けると起動を止める", () => {
    expect(() => assertAuthEnvAtStartup({ VERCEL_ENV: "production" })).toThrow(AuthConfigError)
  })

  it("本番で RESEND_API_KEY が欠けると起動を止める", () => {
    expect(() => assertAuthEnvAtStartup(PROD_AUTH_ENV)).toThrow(EmailConfigError)
  })

  const PROD_EMAIL_ENV = {
    RESEND_API_KEY: "re_dummy",
    EMAIL_FROM: "noreply@mail.kounoco.net",
    OTP_ALERT_EMAIL: "admin@example.com",
  }
  // 32 バイトの鍵（印のない本番用の形）
  const PROD_FIELD_ENV = {
    FIELD_ENCRYPTION_KEYS: `1:${Buffer.alloc(32, 7).toString("base64")}`,
    FIELD_ENCRYPTION_ACTIVE_KEY: "1",
    EMAIL_LOOKUP_KEY: Buffer.alloc(32, 9).toString("base64"),
  }

  it("本番ですべてそろっていれば通る", () => {
    expect(() => assertAuthEnvAtStartup({ ...PROD_AUTH_ENV, ...PROD_EMAIL_ENV, ...PROD_FIELD_ENV })).not.toThrow()
  })

  it("本番で列の暗号化の鍵が欠けると起動を止める（#297）", () => {
    expect(() => assertAuthEnvAtStartup({ ...PROD_AUTH_ENV, ...PROD_EMAIL_ENV })).toThrow(FieldEncryptionConfigError)
  })

  it.each(["production", "preview"])("VERCEL_ENV=%s ではテスト用の鍵で起動できない（#297）", (VERCEL_ENV) => {
    const testKey = Buffer.from("test-only-field-key-v1-000000000").toString("base64")
    expect(() =>
      assertAuthEnvAtStartup({
        ...PROD_AUTH_ENV,
        ...PROD_EMAIL_ENV,
        VERCEL_ENV,
        FIELD_ENCRYPTION_KEYS: `1:${testKey}`,
        FIELD_ENCRYPTION_ACTIVE_KEY: "1",
      })
    ).toThrow(FieldEncryptionConfigError)
  })

  it("本番でメールの照合の鍵が欠けると起動を止める（#297）", () => {
    expect(() =>
      assertAuthEnvAtStartup({ ...PROD_AUTH_ENV, ...PROD_EMAIL_ENV, ...PROD_FIELD_ENV, EMAIL_LOOKUP_KEY: undefined })
    ).toThrow(
      EmailLookupConfigError
    )
  })

  it.each(["production", "preview"])("VERCEL_ENV=%s ではテスト用のメールの照合の鍵で起動できない（#297）", (VERCEL_ENV) => {
    expect(() =>
      assertAuthEnvAtStartup({
        ...PROD_AUTH_ENV,
        ...PROD_EMAIL_ENV,
        ...PROD_FIELD_ENV,
        VERCEL_ENV,
        EMAIL_LOOKUP_KEY: Buffer.from("test-only-email-lookup-key-00000").toString("base64"),
      })
    ).toThrow(EmailLookupConfigError)
  })

  it("ローカルの開発では、何も設定しなくても通る", () => {
    expect(() => assertAuthEnvAtStartup({ NODE_ENV: "development" })).not.toThrow()
  })

  it("register は Node.js のランタイムでだけ確かめる", async () => {
    vi.stubEnv("VERCEL_ENV", "production")
    vi.stubEnv("BETTER_AUTH_SECRET", "")
    vi.stubEnv("NEXT_RUNTIME", "edge")
    await expect(register()).resolves.toBeUndefined()
    vi.stubEnv("NEXT_RUNTIME", "nodejs")
    await expect(register()).rejects.toThrow(AuthConfigError)
  })
})
