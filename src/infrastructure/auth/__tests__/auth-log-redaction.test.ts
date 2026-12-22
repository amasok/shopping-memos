// @vitest-environment node
import { format } from "node:util"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { drizzle } from "drizzle-orm/postgres-js"
import postgres from "postgres"
import * as schema from "@/infrastructure/db/drizzle/schema"
import { OtpEventRepository } from "@/modules/identity/infrastructure/OtpEventRepository"
import { resolveAuthEnv } from "../env"
import { createAuthRouteHandler } from "../route"
import { createAuth, SEND_OTP_PATH, SIGN_IN_OTP_PATH } from "../server"

/**
 * DB につながらないときに、本物の Better Auth が出すログに個人の情報が入らないこと（#313）。
 * つながらない DB を渡すだけなので、実 DB は要らない
 */
const BASE = "http://localhost:3000"
const EMAIL = "hanako.log@example.com"
const IP = "203.0.113.77"

describe("DB のエラーのときの認証のログ", () => {
  let client: postgres.Sql
  let lines: string[] = []

  beforeAll(() => {
    // ポート 1 は待ち受けていないので、すぐに ECONNREFUSED になる
    client = postgres("postgresql://x:x@127.0.0.1:1/x", { max: 1, connect_timeout: 2, onnotice: () => {} })
  })
  afterAll(() => client.end({ timeout: 1 }))
  afterEach(() => vi.restoreAllMocks())

  function setup({ otpEventsWork = false } = {}) {
    lines = []
    for (const m of ["error", "warn", "info", "log", "debug"] as const) {
      vi.spyOn(console, m).mockImplementation((...args) => void lines.push(format(...args)))
    }
    const env = resolveAuthEnv({})
    const db = drizzle(client, { schema })
    const otpEvents = new OtpEventRepository(db, env.otpEventHmacKey)
    if (otpEventsWork) {
      vi.spyOn(otpEvents, "guardSend").mockResolvedValue({ kind: "send" } as never)
      vi.spyOn(otpEvents, "addressCounts").mockResolvedValue({ sentLast24h: 0, failuresSinceUnlockLast24h: 0 })
    }
    const auth = createAuth({
      db,
      env,
      emailSender: { async sendOtp() {}, async sendNotice() {} },
      otpEvents,
      verifyTurnstile: async () => true,
    })
    return { auth, route: createAuthRouteHandler({ handle: (r) => auth.handler(r), trustedOrigins: () => [BASE], passkeyEnabled: () => false }) }
  }

  const post = (path: string, body: unknown) =>
    new Request(`${BASE}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, "x-real-ip": IP, "x-turnstile-token": "ok" },
      body: JSON.stringify(body),
    })

  function expectSafeLogs() {
    const out = lines.join("\n")
    expect(out).toContain("[auth]")
    expect(out).not.toContain(EMAIL)
    expect(out).not.toContain(IP)
    expect(out).not.toMatch(/Failed query|params/)
  }

  it.each([
    ["コードの送信", SEND_OTP_PATH, { email: EMAIL, type: "sign-in" }],
    ["コードの照合", SIGN_IN_OTP_PATH, { email: EMAIL, otp: "123456" }],
  ])("%s で DB が落ちていても、500 を返し、ログにメールアドレスと IP を出さない", async (_label, path, body) => {
    const { route } = setup()
    const res = await route(post(path, body))
    expect(res.status).toBe(500)
    expect(await res.text()).toBe("")
    expectSafeLogs()
  })

  it("rate limit を通らない呼び出しでも、投げるエラーは呼び出し側に渡り、ログには値を出さない", async () => {
    const { auth } = setup({ otpEventsWork: true })
    await expect(
      auth.api.sendVerificationOTP({ body: { email: EMAIL, type: "sign-in" }, headers: new Headers({ "x-real-ip": IP, "x-turnstile-token": "ok" }) })
    ).rejects.toThrow()
    expect(lines.join("\n")).not.toContain(EMAIL)
  })

  it("信用できない長い callbackURL を送られても、すぐに断って短く記録する", async () => {
    const { auth, route } = setup()
    const ctx = await auth.$context
    ctx.rateLimit.enabled = false
    // テストの環境では既定で切れるので、本番と同じくオリジンの確認を入れる
    ctx.skipOriginCheck = false
    const start = performance.now()
    const res = await route(post("/sign-out", { callbackURL: `https://evil.example/${"a".repeat(100_000)}` }))
    expect(performance.now() - start).toBeLessThan(1000)
    expect(res.status).toBe(403)
    // 意図した 4xx の本文は変えない
    expect(await res.json()).toMatchObject({ code: "INVALID_CALLBACK_URL" })
    expect(lines.join("\n")).toContain("Invalid callbackURL")
    expect(lines.every((l) => l.length < 1500)).toBe(true)
  })

  it("ハンドラーの中（rate limit の後）で起きた DB のエラーも、下の層の console.error に出さない", async () => {
    const { auth, route } = setup({ otpEventsWork: true })
    // rate limit だけを切り、hooks と本体の DB のエラーが router まで届くようにする
    const ctx = await auth.$context
    ctx.rateLimit.enabled = false
    const res = await route(post(SEND_OTP_PATH, { email: EMAIL, type: "sign-in" }))
    expect(res.status).toBe(500)
    expect(lines.join("\n")).not.toContain("SERVER_ERROR")
    expectSafeLogs()
  })
})
