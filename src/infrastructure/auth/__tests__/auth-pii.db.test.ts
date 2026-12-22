// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { emailLookupHash } from "@/infrastructure/crypto/emailLookup"
import { createKeyedHasher } from "@/infrastructure/crypto/keyedHash"
import { createSoftAuthenticator } from "@/test/softAuthenticator"

/**
 * 認証の記録（セッション・検証・回数制限・otp_events）にメールアドレスと IP の平文が残らないことと、
 * 平文の値を受け付けないこと（#306 の段階 4）を、認証の route を通して実 DB で確かめる。
 * 平文の行が残った DB に migration を当てた後の動きは auth-pii-contract-migration.db.test.ts
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 * IP が取れない場合は auth-pii-no-ip.db.test.ts（NODE_ENV を変えて流すため、ファイルを分けている）
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const current = vi.hoisted(() => ({ auth: undefined as unknown }))
vi.mock("../server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../server")>()
  return { ...actual, getAuth: async () => current.auth }
})

type Schema = typeof import("@/infrastructure/db/drizzle/schema")

const ORIGIN = "http://localhost:3000"
const RP_ID = "localhost"
const USER_AGENT = "TestBrowser/1.0"

function mergeCookies(cookie: string, res: Response): string {
  const jar = new Map(
    cookie
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => [s.slice(0, s.indexOf("=")), s.slice(s.indexOf("=") + 1)] as const)
  )
  for (const line of res.headers.getSetCookie()) {
    const pair = line.split(";")[0]
    jar.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1))
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ")
}

describe.skipIf(!TEST_DB_URL)("認証の記録のメールと IP（実 DB）", () => {
  let client: import("postgres").Sql
  let db: import("drizzle-orm/postgres-js").PostgresJsDatabase<Schema>
  let schema: Schema
  let drizzle: typeof import("drizzle-orm")
  let server: typeof import("../server")
  let createAuthRouteHandler: typeof import("../route").createAuthRouteHandler
  let createContext: typeof import("@/infrastructure/trpc/server").createContext
  let appRouter: typeof import("@/infrastructure/trpc/routers").appRouter
  let resolveAuthEnv: typeof import("../env").resolveAuthEnv
  let Repo: typeof import("@/modules/identity/infrastructure/OtpEventRepository").OtpEventRepository
  const emails: string[] = []

  beforeAll(async () => {
    const postgres = (await import("postgres")).default
    schema = await import("@/infrastructure/db/drizzle/schema")
    client = postgres(TEST_DB_URL!, { max: 5, prepare: false, onnotice: () => {} })
    db = (await import("drizzle-orm/postgres-js")).drizzle(client, { schema })
    drizzle = await import("drizzle-orm")
    server = await import("../server")
    createAuthRouteHandler = (await import("../route")).createAuthRouteHandler
    createContext = (await import("@/infrastructure/trpc/server")).createContext
    appRouter = (await import("@/infrastructure/trpc/routers")).appRouter
    resolveAuthEnv = (await import("../env")).resolveAuthEnv
    Repo = (await import("@/modules/identity/infrastructure/OtpEventRepository")).OtpEventRepository
  })

  afterAll(async () => {
    if (!db) return
    if (emails.length) {
      const repo = new Repo(db, resolveAuthEnv({}).otpEventHmacKey)
      await db.delete(schema.users).where(drizzle.inArray(schema.users.emailHash, emails.map((e) => emailLookupHash(e)!)))
      await db
        .delete(schema.otpEvents)
        .where(drizzle.inArray(schema.otpEvents.emailHash, emails.map((e) => repo.hashEmail(e))))
    }
    await client.end()
  })

  let ipSeq = 0
  function newIp() {
    // ほかの db テストのファイル（10.11.*〜10.15.*・10.19.*）と重ならない
    ipSeq++
    return `10.16.0.${ipSeq}`
  }

  function setup() {
    const env = { ...resolveAuthEnv({}), baseURL: ORIGIN, trustedOrigins: [ORIGIN], passkey: { rpID: RP_ID } }
    const mails: { to: string; otp: string }[] = []
    let clock = Date.now()
    const repo = new Repo(db, env.otpEventHmacKey)
    const auth = server.createAuth({
      db,
      env,
      emailSender: {
        async sendOtp({ to, otp }) {
          mails.push({ to, otp })
        },
        async sendNotice() {},
      },
      otpEvents: repo,
      verifyTurnstile: async () => true,
      now: () => new Date(clock),
    })
    current.auth = auth
    const route = createAuthRouteHandler({
      handle: (r) => auth.handler(r),
      trustedOrigins: () => env.trustedOrigins,
      passkeyEnabled: () => true,
    })
    const ip = newIp()
    const email = `${crypto.randomUUID()}@example.com`
    emails.push(email)

    const call = (
      method: string,
      path: string,
      { body, cookie, fromIp = ip }: { body?: unknown; cookie?: string; fromIp?: string } = {}
    ) =>
      route(
        new Request(`${ORIGIN}/api/auth${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
            "user-agent": USER_AGENT,
            "x-real-ip": fromIp,
            "x-turnstile-token": "ok",
            ...(cookie ? { cookie } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
      )
    const send = (to = email, fromIp = ip) =>
      call("POST", server.SEND_OTP_PATH, { body: { email: to, type: "sign-in" }, fromIp })
    const signIn = (otp: string) => call("POST", server.SIGN_IN_OTP_PATH, { body: { email, otp } })
    const lastOtp = () => [...mails].reverse().find((m) => m.to === email)!.otp

    async function login() {
      expect((await send()).status).toBe(200)
      const res = await signIn(lastOtp())
      expect(res.status).toBe(200)
      return { cookie: mergeCookies("", res), userId: (await res.json()).user.id as string }
    }

    /** 保護された tRPC の手続きを、この Cookie で呼ぶ */
    async function callProtected(cookie: string) {
      const ctx = await createContext({ req: new Request(`${ORIGIN}/api/trpc/x`, { headers: { cookie } }) })
      return appRouter.createCaller(ctx).identity.getGroups()
    }

    return { env, repo, mails, ip, email, call, send, signIn, lastOtp, login, callProtected, advance: (ms: number) => (clock += ms) }
  }

  /** テーブルの全部の行の全部の列を文字列にしたもの（DB の値のまま） */
  async function dump(table: "auth_verifications" | "rate_limits"): Promise<string> {
    const rows = await client`SELECT row_to_json(t)::text AS row FROM ${client(table)} t`
    return rows.map((r) => r.row).join("\n")
  }

  describe("セッションの IP と User-Agent", () => {
    it("ログインしたセッションの IP と User-Agent は暗号文で保存され、保護された手続きを呼べる", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      const [raw] = await client`SELECT ip_address, user_agent FROM auth_sessions WHERE user_id = ${userId}`
      for (const value of [raw.ip_address, raw.user_agent]) {
        expect(value).toMatch(/^s1\.1\./)
        expect(value).not.toContain(t.ip)
        expect(value).not.toContain(USER_AGENT)
      }
      const [row] = await db.select().from(schema.authSessions).where(drizzle.eq(schema.authSessions.userId, userId))
      expect(row).toMatchObject({ ipAddress: t.ip, userAgent: USER_AGENT })
      expect(await t.callProtected(cookie)).toEqual([])
    })

    it.each(["ip_address", "user_agent"])(
      "%s に平文が入ったセッションは断り、応答とログに値を出さない",
      async (column) => {
        const t = setup()
        const { cookie, userId } = await t.login()
        const plain = `plain-${crypto.randomUUID()}`
        await client`UPDATE auth_sessions SET ${client(column)} = ${plain} WHERE user_id = ${userId}`
        const log = vi.spyOn(console, "error").mockImplementation(() => {})
        try {
          const res = await t.call("GET", "/get-session", { cookie })
          expect(res.status).toBe(500)
          expect(await res.text()).not.toContain(plain)
          await expect(t.callProtected(cookie)).rejects.toThrow()
          expect(log.mock.calls.flat().map(String).join("\n")).not.toContain(plain)
        } finally {
          log.mockRestore()
        }
      }
    )

    it("migration で IP・User-Agent が NULL になったセッションでも、ログインが続く（期限の延長も）", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      await client`UPDATE auth_sessions SET ip_address = NULL, user_agent = NULL,
        expires_at = now() + interval '28 days', updated_at = now() - interval '2 days' WHERE user_id = ${userId}`
      expect((await t.call("GET", "/get-session", { cookie })).status).toBe(200)
      expect(await t.callProtected(cookie)).toEqual([])
    })
  })

  describe("検証の表", () => {
    it("コードを送っても検証の表にメールアドレスは残らず、そのコードでログインできる", async () => {
      const t = setup()
      expect((await t.send()).status).toBe(200)
      const identifier = createKeyedHasher(t.env.otpEventHmacKey, "authVerificationIdentifier")(`sign-in-otp-${t.email}`)
      const rows = await client`SELECT value FROM auth_verifications WHERE identifier = ${identifier}`
      expect(rows).toHaveLength(1)
      expect(rows[0].value).toMatch(/^s1\.1\./)
      const all = await dump("auth_verifications")
      expect(all).not.toContain(t.email)
      expect((await t.signIn(t.lastOtp())).status).toBe(200)
    })

    it("まちがったコードの後の書き直しでもメールアドレスは残らず、続けて正しいコードでログインできる", async () => {
      const t = setup()
      await t.send()
      const otp = t.lastOtp()
      expect((await t.signIn(otp === "000000" ? "111111" : "000000")).status).toBe(400)
      const all = await dump("auth_verifications")
      expect(all).not.toContain(t.email)
      expect((await t.signIn(otp)).status).toBe(200)
    })

    it("パスキーの登録を始めても検証の表にメールアドレスは残らず、続けて登録できる", async () => {
      const t = setup()
      const { cookie } = await t.login()
      const optionsRes = await t.call("GET", "/passkey/generate-register-options", { cookie })
      expect(optionsRes.status).toBe(200)
      const options = await optionsRes.json()
      expect(await dump("auth_verifications")).not.toContain(t.email)
      // 復号すればメールアドレスの入った JSON なので、暗号化していなければ残っていた
      // （並列のほかのテストが平文の行を作ることがあるので、暗号文の行だけを復号する）
      const values = await db
        .select({ value: schema.authVerifications.value })
        .from(schema.authVerifications)
        .where(drizzle.sql`left(auth_verifications.value, 3) = 's1.'`)
      expect(values.some((v) => v.value.includes(t.email))).toBe(true)

      const res = await t.call("POST", "/passkey/verify-registration", {
        cookie: mergeCookies(cookie, optionsRes),
        body: {
          response: createSoftAuthenticator().register({ challenge: options.challenge, origin: ORIGIN, rpID: RP_ID }),
        },
      })
      expect(res.status).toBe(200)
    })

    it.each([
      ["平文", false],
      ["暗号文", true],
    ])("identifier が平文の行のコード（value は%s）では、期限切れと同じ応答になり、照合に数えない", async (_label, keepValue) => {
      const t = setup()
      await t.send()
      const hashed = createKeyedHasher(t.env.otpEventHmacKey, "authVerificationIdentifier")(`sign-in-otp-${t.email}`)
      const identifier = `sign-in-otp-${t.email}`
      const value = `${await server.createOtpHasher(t.env.secret)(t.lastOtp())}:0`
      const updated = keepValue
        ? await client`UPDATE auth_verifications SET identifier = ${identifier} WHERE identifier = ${hashed} RETURNING id`
        : await client`UPDATE auth_verifications SET identifier = ${identifier}, value = ${value} WHERE identifier = ${hashed} RETURNING id`
      expect(updated).toHaveLength(1)
      try {
        const res = await t.signIn(t.lastOtp())
        expect(res.status).toBe(400)
        expect((await res.json()).code).toBe("OTP_EXPIRED")
        const attempts = await client`SELECT id FROM otp_events
          WHERE email_hash = ${t.repo.hashEmail(t.email)} AND kind = 'attempted'`
        expect(attempts).toHaveLength(0)
      } finally {
        await client`DELETE FROM auth_verifications WHERE identifier = ${identifier}`
      }
    })
  })

  describe("回数制限", () => {
    it("1 分の回数制限の表に IP は残らず、4 回目の送信は 429 で断る", async () => {
      const t = setup()
      const statuses = []
      for (let i = 0; i < 4; i++) {
        const to = `${crypto.randomUUID()}@example.com`
        emails.push(to)
        statuses.push((await t.send(to)).status)
      }
      expect(statuses).toEqual([200, 200, 200, 429])
      const hashed = createKeyedHasher(t.env.otpEventHmacKey, "rateLimitKey")(`${t.ip}|${server.SEND_OTP_PATH}`)
      expect(await client`SELECT count FROM rate_limits WHERE key = ${hashed}`).toEqual([{ count: 3 }])
      const all = await dump("rate_limits")
      expect(all).not.toContain(t.ip)
      // 平文のキー（<IP>|<パス>）は 1 つもない
      expect(all).not.toContain("|")
    })

    it("同じ IP から 24 時間に 21 通目は送られず、記録の ip_hash はすべて同じ値になる", async () => {
      const t = setup()
      const statuses: number[] = []
      const hashes: string[] = []
      for (let i = 0; i < 21; i++) {
        const to = `${crypto.randomUUID()}@example.com`
        emails.push(to)
        hashes.push(t.repo.hashEmail(to))
        // 1 分の上限を超えない間隔で送ったことにする（rate_limits は実時刻で数えるので、行を消す）
        await client`DELETE FROM rate_limits WHERE key = ${createKeyedHasher(t.env.otpEventHmacKey, "rateLimitKey")(`${t.ip}|${server.SEND_OTP_PATH}`)}`
        statuses.push((await t.send(to)).status)
        t.advance(61 * 1000)
      }
      expect(statuses).toEqual([...Array(20).fill(200), 429])
      expect(t.mails).toHaveLength(20)
      const rows = await client`SELECT DISTINCT ip_hash FROM otp_events WHERE email_hash IN ${client(hashes)}`
      expect(rows.map((r) => r.ip_hash)).toEqual([t.repo.hashIp(t.ip)])
    })
  })
})
