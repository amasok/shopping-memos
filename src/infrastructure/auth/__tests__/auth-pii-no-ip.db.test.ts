// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { emailLookupHash } from "@/infrastructure/crypto/emailLookup"

/**
 * IP も User-Agent も取れない要求のログイン（#306 の段階 1）を実 DB で確かめる
 *
 * Better Auth の getIP は、NODE_ENV が test・development か TEST があると、IP が取れないときに 127.0.0.1 を返す。
 * 本番と同じ「取れない」にするため、Better Auth を読み込む前に NODE_ENV と TEST を変える（このファイルだけ）
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const current = vi.hoisted(() => {
  if (process.env.DB_TEST_URL) {
    vi.stubEnv("NODE_ENV", "production")
    vi.stubEnv("TEST", "")
  }
  return { auth: undefined as unknown }
})

const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("../server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../server")>()
  return { ...actual, getAuth: async () => current.auth }
})

const ORIGIN = "http://localhost:3000"

describe.skipIf(!TEST_DB_URL)("IP と User-Agent が取れないログイン（実 DB）", () => {
  let client: import("postgres").Sql
  let userId: string | undefined
  let emailHash: string | undefined

  beforeAll(async () => {
    client = (await import("postgres")).default(TEST_DB_URL!, { max: 3, prepare: false, onnotice: () => {} })
  })

  afterAll(async () => {
    vi.unstubAllEnvs()
    if (!client) return
    if (userId) await client`DELETE FROM users WHERE id = ${userId}`
    if (emailHash) await client`DELETE FROM otp_events WHERE email_hash = ${emailHash}`
    await client.end()
  })

  it("ログインでき、そのセッションで保護された手続きを呼べる", async () => {
    const schema = await import("@/infrastructure/db/drizzle/schema")
    const db = (await import("drizzle-orm/postgres-js")).drizzle(client, { schema })
    const server = await import("../server")
    const { resolveAuthEnv } = await import("../env")
    const { createContext } = await import("@/infrastructure/trpc/server")
    const { appRouter } = await import("@/infrastructure/trpc/routers")
    const { OtpEventRepository } = await import("@/modules/identity/infrastructure/OtpEventRepository")
    const { decodeEncryptedValue } = await import("@/infrastructure/db/drizzle/encryptedText")

    const env = { ...resolveAuthEnv({ NODE_ENV: "test" }), baseURL: ORIGIN, trustedOrigins: [ORIGIN] }
    const repo = new OtpEventRepository(db, env.otpEventHmacKey)
    const mails: string[] = []
    const auth = server.createAuth({
      db,
      env,
      emailSender: {
        async sendOtp({ otp }) {
          mails.push(otp)
        },
        async sendNotice() {},
      },
      otpEvents: repo,
      verifyTurnstile: async () => true,
    })
    current.auth = auth
    const email = `${crypto.randomUUID()}@example.com`
    emailHash = repo.hashEmail(email)
    const post = (path: string, body: unknown) =>
      auth.handler(
        new Request(`${ORIGIN}/api/auth${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: ORIGIN, "x-turnstile-token": "ok" },
          body: JSON.stringify(body),
        })
      )

    expect((await post(server.SEND_OTP_PATH, { email, type: "sign-in" })).status).toBe(200)
    const res = await post(server.SIGN_IN_OTP_PATH, { email, otp: mails[0] })
    expect(res.status).toBe(200)
    userId = (await res.json()).user.id as string
    expect(emailLookupHash(email)).not.toBeNull()

    // Better Auth は、取れない値を空文字で書く。空文字も暗号化される
    const [raw] = await client`SELECT ip_address, user_agent FROM auth_sessions WHERE user_id = ${userId}`
    for (const [column, value] of Object.entries(raw)) {
      expect(value).toMatch(/^s1\.1\./)
      expect(decodeEncryptedValue(value, { table: "auth_sessions", column })).toBe("")
    }
    // otp_events は、取れない IP を unknown として数える
    const events = await client`SELECT DISTINCT ip_hash FROM otp_events WHERE email_hash = ${emailHash}`
    expect(events.map((e) => e.ip_hash)).toEqual([repo.hashIp("unknown")])

    const cookie = res.headers.getSetCookie()[0].split(";")[0]
    const ctx = await createContext({ req: new Request(`${ORIGIN}/api/trpc/x`, { headers: { cookie } }) })
    expect(ctx.userId).toBe(userId)
    expect(await appRouter.createCaller(ctx).identity.getGroups()).toEqual([])
  })
})
