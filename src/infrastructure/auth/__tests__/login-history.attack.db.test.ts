// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { emailLookupHash } from "@/infrastructure/crypto/emailLookup"
import { withEmailHash } from "@/test/userRows"

/**
 * ログイン履歴と期限の掃除を壊しにいくテスト（#306 の段階 2。境界・同時実行・失敗・ログへの漏れ）
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

type Schema = typeof import("@/infrastructure/db/drizzle/schema")
type Db = import("drizzle-orm/postgres-js").PostgresJsDatabase<Schema>

const ORIGIN = "http://localhost:3000"
const USER_AGENT = "AttackBrowser/9.9"
const DAY = 24 * 60 * 60 * 1000
const SECRET_IP = "198.51.100.77"

describe.skipIf(!TEST_DB_URL)("ログイン履歴と掃除への攻撃（実 DB）", () => {
  let client: import("postgres").Sql
  let db: Db
  let schema: Schema
  let drizzle: typeof import("drizzle-orm")
  let makeDb: () => Db
  let server: typeof import("../server")
  let createAuthRouteHandler: typeof import("../route").createAuthRouteHandler
  let resolveAuthEnv: typeof import("../env").resolveAuthEnv
  let Otp: typeof import("@/modules/identity/infrastructure/OtpEventRepository").OtpEventRepository
  let Logins: typeof import("@/modules/identity/infrastructure/LoginEventRepository").LoginEventRepository
  let purge: typeof import("@/modules/identity/infrastructure/authRecordPurge")
  const emails: string[] = []
  const userIds: string[] = []

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    const postgres = (await import("postgres")).default
    const pg = await import("drizzle-orm/postgres-js")
    schema = await import("@/infrastructure/db/drizzle/schema")
    client = postgres(TEST_DB_URL!, { max: 10, prepare: false, onnotice: () => {} })
    makeDb = () => pg.drizzle(client, { schema })
    db = makeDb()
    drizzle = await import("drizzle-orm")
    server = await import("../server")
    createAuthRouteHandler = (await import("../route")).createAuthRouteHandler
    resolveAuthEnv = (await import("../env")).resolveAuthEnv
    Otp = (await import("@/modules/identity/infrastructure/OtpEventRepository")).OtpEventRepository
    Logins = (await import("@/modules/identity/infrastructure/LoginEventRepository")).LoginEventRepository
    purge = await import("@/modules/identity/infrastructure/authRecordPurge")
  })

  afterEach(() => vi.restoreAllMocks())

  afterAll(async () => {
    if (!db) return
    const repo = new Otp(db, resolveAuthEnv({}).otpEventHmacKey)
    if (emails.length) {
      await db
        .delete(schema.users)
        .where(drizzle.inArray(schema.users.emailHash, emails.map((e) => emailLookupHash(e)!)))
      await db
        .delete(schema.otpEvents)
        .where(drizzle.inArray(schema.otpEvents.emailHash, emails.map((e) => repo.hashEmail(e))))
    }
    if (userIds.length) await db.delete(schema.users).where(drizzle.inArray(schema.users.id, userIds))
    await client.end()
  })

  let ipSeq = 0

  function setup({ authDb = makeDb() }: { authDb?: Db } = {}) {
    const env = { ...resolveAuthEnv({}), baseURL: ORIGIN, trustedOrigins: [ORIGIN] }
    const mails: string[] = []
    const repo = new Otp(db, env.otpEventHmacKey)
    const auth = server.createAuth({
      db: authDb,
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
    const route = createAuthRouteHandler({
      handle: (r) => auth.handler(r),
      trustedOrigins: () => env.trustedOrigins,
      passkeyEnabled: () => false,
    })
    // ほかの db テストのファイルと重ならない範囲
    const ip = `10.62.0.${++ipSeq}`
    const email = `${crypto.randomUUID()}@example.com`
    emails.push(email)

    const call = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
      route(
        new Request(`${ORIGIN}/api/auth${path}`, {
          method,
          headers: { "content-type": "application/json", origin: ORIGIN, "x-turnstile-token": "ok", ...headers },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
      )
    const defaults = { "x-real-ip": ip, "user-agent": USER_AGENT }
    const send = async (headers: Record<string, string> = defaults) => {
      expect((await call("POST", server.SEND_OTP_PATH, headers, { email, type: "sign-in" })).status).toBe(200)
      return mails.at(-1)!
    }
    const signIn = (otp: string, headers: Record<string, string> = defaults) =>
      call("POST", server.SIGN_IN_OTP_PATH, headers, { email, otp })
    async function login(headers: Record<string, string> = defaults) {
      const res = await signIn(await send(headers), headers)
      expect(res.status).toBe(200)
      const cookie = res.headers
        .getSetCookie()
        .map((line) => line.split(";")[0])
        .join("; ")
      return { cookie, userId: (await res.json()).user.id as string }
    }
    return { ip, email, call, send, signIn, login }
  }

  async function newUser(): Promise<string> {
    const id = crypto.randomUUID()
    userIds.push(id)
    await db.insert(schema.users).values(withEmailHash({ id, email: `${id}@example.com` }))
    return id
  }
  const historyOf = (userId: string, on: Db = db) =>
    on.select().from(schema.loginEvents).where(drizzle.eq(schema.loginEvents.userId, userId))
  const sessionsOf = (userId: string) =>
    db.select().from(schema.authSessions).where(drizzle.eq(schema.authSessions.userId, userId))
  const addHistory = (userId: string, createdAt: Date, n = 1) =>
    db.insert(schema.loginEvents).values(
      Array.from({ length: n }, () => ({
        id: crypto.randomUUID(),
        userId,
        method: "email-otp",
        ip: SECRET_IP,
        userAgent: USER_AGENT,
        createdAt,
      }))
    )
  const record = (userId: string, now: Date, values: { ipAddress?: string | null; userAgent?: string | null } = {}) =>
    new Logins(db).record(
      { userId, path: "/sign-in/email-otp", ipAddress: SECRET_IP, userAgent: USER_AGENT, ...values },
      now
    )

  function captureLogs() {
    const lines: string[] = []
    for (const level of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map((a) => (typeof a === "string" ? a : String(a) + JSON.stringify(a))).join(" "))
      })
    }
    return () => lines.join("\n")
  }

  describe("上限", () => {
    it("ほかの利用者が上限に達していても、自分の履歴は残る", async () => {
      const [noisy, victim] = [await newUser(), await newUser()]
      await addHistory(noisy, new Date(), 50)
      await record(victim, new Date())
      expect(await historyOf(victim)).toHaveLength(1)
    })

    it("ちょうど 24 時間前の行は数えず、1 ミリ秒新しければ数える。古い行は押し出さない", async () => {
      captureLogs()
      const now = new Date()
      const [outside, inside] = [await newUser(), await newUser()]
      await addHistory(outside, new Date(now.getTime() - DAY), 50)
      await addHistory(inside, new Date(now.getTime() - DAY + 1), 50)
      const before = (await historyOf(inside)).map((r) => r.id).sort()
      await record(outside, now)
      await record(inside, now)
      expect(await historyOf(outside)).toHaveLength(51)
      expect((await historyOf(inside)).map((r) => r.id).sort()).toEqual(before)
    })

    it("上限の手前で同時にログインしても投げず、超えるのは同時の数まで。上限の後は増えない", async () => {
      captureLogs()
      const user = await newUser()
      await addHistory(user, new Date(), 49)
      await Promise.all(Array.from({ length: 8 }, () => record(user, new Date())))
      const after = (await historyOf(user)).length
      expect(after).toBeGreaterThanOrEqual(50)
      expect(after).toBeLessThanOrEqual(57)
      await Promise.all(Array.from({ length: 8 }, () => record(user, new Date())))
      expect(await historyOf(user)).toHaveLength(after)
    })
  })

  describe("値が取れないログインと整形", () => {
    it("IP と User-Agent がなくても 1 件残り、unknown と空文字を暗号化して持つ", async () => {
      const user = await newUser()
      await record(user, new Date(), { ipAddress: null, userAgent: null })
      const [row] = await historyOf(user)
      expect(row).toMatchObject({ ip: "unknown", userAgent: "" })
      const [raw] = await client`SELECT ip, user_agent FROM login_events WHERE user_id = ${user}`
      expect(raw.ip).toMatch(/^s1\./)
      expect(raw.user_agent).toMatch(/^s1\./)
    })

    it("User-Agent のヘッダがないログインも、履歴に残る", async () => {
      const t = setup()
      const { userId } = await t.login({ "x-real-ip": t.ip })
      const rows = await historyOf(userId)
      expect(rows).toHaveLength(1)
      expect(rows[0].userAgent).toBe("")
    })

    it("IPv6 のログインは、/64 にまとめた IP を残す", async () => {
      const t = setup()
      const { userId } = await t.login({ "x-real-ip": "2001:db8:aaaa:bbbb:1:2:3:4", "user-agent": USER_AGENT })
      const [row] = await historyOf(userId)
      expect(row.ip).toMatch(/^2001:0?db8:aaaa:bbbb:/i)
      expect(row.ip).not.toMatch(/:0*1:0*2:0*3:0*4$/)
    })
  })

  describe("セッションと履歴の対応", () => {
    it("同じコードで同時にログインしても、履歴の数はできたセッションの数と同じ", async () => {
      const t = setup()
      const otp = await t.send()
      const results = await Promise.all([t.signIn(otp), t.signIn(otp), t.signIn(otp)])
      const ok = results.filter((r) => r.status === 200)
      expect(ok.length).toBeGreaterThanOrEqual(1)
      const userId = (await ok[0].json()).user.id as string
      expect(await historyOf(userId)).toHaveLength((await sessionsOf(userId)).length)
    })

    it("セッションの期限を延ばしただけでは、履歴は増えない", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      const stale = new Date(Date.now() + 28 * DAY)
      await db.update(schema.authSessions).set({ expiresAt: stale }).where(drizzle.eq(schema.authSessions.userId, userId))
      const res = await t.call("GET", "/get-session", { cookie, "x-real-ip": t.ip })
      expect((await res.json()).user.id).toBe(userId)
      expect((await sessionsOf(userId))[0].expiresAt.getTime()).toBeGreaterThan(stale.getTime())
      expect(await historyOf(userId)).toHaveLength(1)
    })
  })

  describe("失敗", () => {
    it("履歴の書き込みが DB の本物のエラーでも投げず、ログに IP・User-Agent を出さない", async () => {
      const logs = captureLogs()
      // いない利用者（外部キー違反）。DB のエラーは params に値を持つ
      await expect(record(crypto.randomUUID(), new Date())).resolves.toBeUndefined()
      expect(logs()).toContain("ログイン履歴の記録に失敗しました")
      expect(logs()).not.toContain(SECRET_IP)
      expect(logs()).not.toContain(USER_AGENT)
      expect(logs()).not.toContain("s1.1.")
    })

    it("件数の確かめが失敗したら、投げず、行も書かない", async () => {
      const logs = captureLogs()
      const user = await newUser()
      const broken = makeDb()
      vi.spyOn(broken, "select").mockImplementation((() => {
        throw new Error("boom")
      }) as never)
      await expect(
        new Logins(broken).record(
          { userId: user, path: "/sign-in/email-otp", ipAddress: SECRET_IP, userAgent: USER_AGENT },
          new Date()
        )
      ).resolves.toBeUndefined()
      expect(await historyOf(user)).toHaveLength(0)
      expect(logs()).not.toContain(SECRET_IP)
    })

    it("ログインのついでの掃除が失敗しても、ログインでき、履歴は残り、ログに値を出さない", async () => {
      const failing = makeDb()
      const remove = failing.delete.bind(failing)
      let failed = 0
      vi.spyOn(failing, "delete").mockImplementation(((table: never) => {
        if (table !== (schema.loginEvents as unknown) && table !== (schema.authRecordViews as unknown)) {
          return remove(table)
        }
        failed++
        throw new Error("Failed query: delete")
      }) as never)
      const t = setup({ authDb: failing })
      const otp = await t.send()
      const logs = captureLogs()
      const res = await t.signIn(otp)
      expect(res.status).toBe(200)
      const userId = (await res.json()).user.id as string
      expect(failed).toBe(2)
      expect(await historyOf(userId)).toHaveLength(1)
      expect(logs()).toContain("の削除に失敗しました")
      for (const secret of [t.ip, USER_AGENT, t.email]) expect(logs()).not.toContain(secret)
    })
  })

  describe("掃除の境界", () => {
    class Rollback extends Error {}

    /** 行を足して掃除し、確かめてから取り消す（ほかのテストのファイルの掃除と干渉させない） */
    async function inRollback(run: (tx: Db) => Promise<void>): Promise<void> {
      await expect(
        db.transaction(async (tx) => {
          await run(tx as unknown as Db)
          throw new Rollback()
        })
      ).rejects.toBeInstanceOf(Rollback)
    }

    it("期限ちょうどの行は残り、1 ミリ秒過ぎた行だけが消える", async () => {
      const user = await newUser()
      const now = new Date()
      await inRollback(async (tx) => {
        const edges = [0, 1]
        const at = (ms: number, over: number) => new Date(now.getTime() - ms - over)
        for (const over of edges) {
          await tx.insert(schema.loginEvents).values({
            id: `login-${over}-${user}`,
            userId: user,
            method: "other",
            ip: SECRET_IP,
            userAgent: "",
            createdAt: at(90 * DAY, over),
          })
          await tx.insert(schema.authRecordViews).values({
            id: `view-${over}-${user}`,
            userId: user,
            reason: "調査",
            ip: SECRET_IP,
            createdAt: at(365 * DAY, over),
          })
          await tx.insert(schema.otpEvents).values({
            id: `otp-${over}-${user}`,
            emailHash: user,
            ip: "x",
            ipHash: "h",
            kind: "sent",
            createdAt: at(30 * DAY, over),
          })
          await tx.insert(schema.authSessions).values({
            id: `session-${over}-${user}`,
            token: `session-${over}-${user}`,
            userId: user,
            expiresAt: at(0, over),
          })
          await tx.insert(schema.authVerifications).values({
            id: `verification-${over}-${user}`,
            identifier: `verification-${over}-${user}`,
            value: "v",
            expiresAt: at(0, over),
          })
        }

        await purge.purgeAuthRecords(tx, now)

        const left = await tx.execute(drizzle.sql`
          SELECT id FROM login_events WHERE user_id = ${user}
          UNION ALL SELECT id FROM auth_record_views WHERE user_id = ${user}
          UNION ALL SELECT id FROM otp_events WHERE email_hash = ${user}
          UNION ALL SELECT id FROM auth_sessions WHERE user_id = ${user}
          UNION ALL SELECT id FROM auth_verifications WHERE id LIKE ${`%${user}`}
        `)
        expect([...left].map((r) => r.id as string).sort()).toEqual(
          ["login", "otp", "session", "verification", "view"].map((kind) => `${kind}-0-${user}`)
        )
      })
    })

    it("掃除の後も、送ったばかりのコードと、ほかの利用者のセッション・履歴は使える", async () => {
      const bystander = setup()
      const { cookie, userId } = await bystander.login()
      const pending = setup()
      const otp = await pending.send()
      await purge.purgeAuthRecords(db, new Date())
      expect((await pending.signIn(otp)).status).toBe(200)
      const res = await bystander.call("GET", "/get-session", { cookie, "x-real-ip": bystander.ip })
      expect((await res.json()).user.id).toBe(userId)
      expect(await historyOf(userId)).toHaveLength(1)
    })
  })
})
