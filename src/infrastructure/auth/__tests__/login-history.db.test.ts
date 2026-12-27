// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { emailLookupHash } from "@/infrastructure/crypto/emailLookup"
import { createSoftAuthenticator } from "@/test/softAuthenticator"
import { withEmailHash } from "@/test/userRows"

/**
 * ログイン履歴・期限の掃除・プロフィール画像（#306 の段階 2）を、認証の route と tRPC を通して実 DB で確かめる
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
const RP_ID = "localhost"
const USER_AGENT = "TestBrowser/1.0"
const DAY = 24 * 60 * 60 * 1000
const IMAGE = "https://lh3.googleusercontent.com/a"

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

describe.skipIf(!TEST_DB_URL)("ログイン履歴と認証の記録の掃除（実 DB）", () => {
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
    client = postgres(TEST_DB_URL!, { max: 5, prepare: false, onnotice: () => {} })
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

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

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

  // 10.61.* は、ほかの db テストのファイルと重ならない範囲
  let ipSeq = 0

  function setup({ authDb = makeDb(), ip = `10.61.0.${++ipSeq}` }: { authDb?: Db; ip?: string } = {}) {
    const env = { ...resolveAuthEnv({}), baseURL: ORIGIN, trustedOrigins: [ORIGIN], passkey: { rpID: RP_ID } }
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
      passkeyEnabled: () => true,
    })
    const email = `${crypto.randomUUID()}@example.com`
    emails.push(email)

    const call = (
      method: string,
      path: string,
      { body, cookie, userAgent = USER_AGENT }: { body?: unknown; cookie?: string; userAgent?: string } = {}
    ) =>
      route(
        new Request(`${ORIGIN}/api/auth${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
            "user-agent": userAgent,
            "x-real-ip": ip,
            "x-turnstile-token": "ok",
            ...(cookie ? { cookie } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
      )
    const send = async () => {
      expect((await call("POST", server.SEND_OTP_PATH, { body: { email, type: "sign-in" } })).status).toBe(200)
      return mails.at(-1)!
    }
    const signIn = (otp: string, userAgent?: string) =>
      call("POST", server.SIGN_IN_OTP_PATH, { body: { email, otp }, userAgent })

    async function login(userAgent?: string) {
      const res = await signIn(await send(), userAgent)
      expect(res.status).toBe(200)
      const text = await res.clone().text()
      return { cookie: mergeCookies("", res), userId: (await res.json()).user.id as string, text }
    }

    return { env, repo, ip, email, call, send, signIn, login }
  }

  const historyOf = (userId: string) =>
    db
      .select()
      .from(schema.loginEvents)
      .where(drizzle.eq(schema.loginEvents.userId, userId))
      .orderBy(schema.loginEvents.createdAt)
  const sessionsOf = (userId: string) =>
    db.select().from(schema.authSessions).where(drizzle.eq(schema.authSessions.userId, userId))

  async function newUser(values: { image?: string } = {}): Promise<string> {
    const id = crypto.randomUUID()
    userIds.push(id)
    await db.insert(schema.users).values(withEmailHash({ id, email: `${id}@example.com`, ...values }))
    return id
  }
  const addHistory = (userId: string, createdAt: Date) =>
    db.insert(schema.loginEvents).values({
      id: crypto.randomUUID(),
      userId,
      method: "email-otp",
      ip: "203.0.113.5",
      userAgent: USER_AGENT,
      createdAt,
    })
  const addView = (userId: string, createdAt: Date) =>
    db
      .insert(schema.authRecordViews)
      .values({ id: crypto.randomUUID(), userId, reason: "調査", ip: "203.0.113.5", createdAt })

  /** ログに出た文字列をすべて集める */
  function captureLogs() {
    const lines: string[] = []
    for (const level of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "))
      })
    }
    return () => lines.join("\n")
  }

  describe("ログイン履歴", () => {
    it("メールのコードでログインすると履歴が 1 件残り、IP と User-Agent は暗号文で保存される", async () => {
      const t = setup()
      const { userId } = await t.login()
      const rows = await historyOf(userId)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ method: "email-otp", ip: t.ip, userAgent: USER_AGENT })
      expect(Math.abs(Date.now() - rows[0].createdAt.getTime())).toBeLessThan(60_000)
      const [raw] = await client`SELECT ip, user_agent FROM login_events WHERE user_id = ${userId}`
      expect(raw.ip).toMatch(/^s1\.1\./)
      expect(raw.user_agent).toMatch(/^s1\.1\./)
    })

    it("IPv6 は /64 にまとめて残す", async () => {
      const { clientIpKey } = await import("@/infrastructure/http/clientIp")
      const ip = "2001:db8:61:1:aaaa:bbbb:cccc:dddd"
      const { userId } = await setup({ ip }).login()
      const [row] = await historyOf(userId)
      expect(row.ip).toBe(clientIpKey(new Headers({ "x-real-ip": ip })))
      expect(row.ip).not.toContain("aaaa")
    })

    it("パスキーでログインすると、方法が passkey の履歴が 1 件増え、応答に画像の URL と email の HMAC は入らない", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      const authenticator = createSoftAuthenticator()
      const registerRes = await t.call("GET", "/passkey/generate-register-options", { cookie })
      const registered = await t.call("POST", "/passkey/verify-registration", {
        cookie: mergeCookies(cookie, registerRes),
        body: {
          response: authenticator.register({
            challenge: (await registerRes.json()).challenge,
            origin: ORIGIN,
            rpID: RP_ID,
          }),
        },
      })
      expect(registered.status).toBe(200)
      // 登録ではセッションを作らないので、履歴は増えない
      expect(await historyOf(userId)).toHaveLength(1)
      await db.update(schema.users).set({ image: IMAGE }).where(drizzle.eq(schema.users.id, userId))

      const optionsRes = await t.call("GET", "/passkey/generate-authenticate-options")
      const res = await t.call("POST", "/passkey/verify-authentication", {
        cookie: mergeCookies("", optionsRes),
        body: {
          response: authenticator.authenticate({
            challenge: (await optionsRes.json()).challenge,
            origin: ORIGIN,
            rpID: RP_ID,
          }),
        },
      })
      expect(res.status).toBe(200)
      const rows = await historyOf(userId)
      expect(rows.map((r) => r.method)).toEqual(["email-otp", "passkey"])
      expect(rows[1]).toMatchObject({ ip: t.ip, userAgent: USER_AGENT })

      const text = await res.text()
      expect(JSON.parse(text).user.id).toBe(userId)
      expect(text).not.toContain(IMAGE)
      expect(text).not.toContain("emailHash")
      // 応答を作り直しても、ログインの Cookie は付く
      const session = await t.call("GET", "/get-session", { cookie: mergeCookies("", res) })
      expect((await session.json()).user.id).toBe(userId)
    })

    it("ログアウトしても履歴は残る", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      expect((await t.call("POST", "/revoke-sessions", { cookie, body: {} })).status).toBe(200)
      expect(await sessionsOf(userId)).toHaveLength(0)
      expect(await historyOf(userId)).toHaveLength(1)
    })

    it("まちがったコードでは履歴は増えず、otp_events に照合の記録が 1 件増える", async () => {
      const t = setup()
      const { userId } = await t.login()
      const attempts = async () =>
        (
          await db
            .select({ id: schema.otpEvents.id })
            .from(schema.otpEvents)
            .where(
              drizzle.and(
                drizzle.eq(schema.otpEvents.emailHash, t.repo.hashEmail(t.email)),
                drizzle.eq(schema.otpEvents.kind, "attempted")
              )
            )
        ).length
      const before = await attempts()
      // 再送の間隔（60 秒）を待たずに、もう一度送れるようにする
      await client`UPDATE otp_events SET created_at = created_at - interval '2 minutes' WHERE email_hash = ${t.repo.hashEmail(t.email)}`
      const otp = await t.send()
      expect((await t.signIn(otp === "000000" ? "111111" : "000000")).status).toBe(400)
      expect(await historyOf(userId)).toHaveLength(1)
      expect(await attempts()).toBe(before + 1)
    })

    it("長い User-Agent と制御文字は整えて残す", async () => {
      const t = setup()
      const { userId } = await t.login(`Evil\u001b[2J\u009b${"x".repeat(2000)}`)
      const [row] = await historyOf(userId)
      expect(row.userAgent).toBe(`Evil [2J ${"x".repeat(512)}`.slice(0, 512))
    })

    it("1 日に 50 件を超えるログインは履歴に残さないが、ログインはできる", async () => {
      const t = setup()
      const { userId } = await t.login()
      const logins = new Logins(db)
      const record = (now: Date) =>
        logins.record({ userId, path: "/sign-in/email-otp", ipAddress: "203.0.113.5", userAgent: USER_AGENT }, now)
      const start = Date.now()
      for (let i = 0; i < 49; i++) await record(new Date(start + i))
      expect(await historyOf(userId)).toHaveLength(50)
      const before = (await historyOf(userId)).map((r) => r.id)

      await client`UPDATE otp_events SET created_at = created_at - interval '2 minutes' WHERE email_hash = ${t.repo.hashEmail(t.email)}`
      const otp = await t.send()
      const logs = captureLogs()
      expect((await t.signIn(otp)).status).toBe(200)
      expect(await sessionsOf(userId)).toHaveLength(2)
      expect((await historyOf(userId)).map((r) => r.id)).toEqual(before)
      expect(logs()).toContain("ログイン履歴が 1 日の上限に達した")
      for (const secret of [t.ip, USER_AGENT, t.email]) expect(logs()).not.toContain(secret)

      // 24 時間たてば、また残る
      await record(new Date(start + DAY + 60_000))
      expect(await historyOf(userId)).toHaveLength(51)
    })

    it("履歴の記録に失敗してもログインでき、ログに値は出ない", async () => {
      const failing = makeDb()
      const insert = failing.insert.bind(failing)
      vi.spyOn(failing, "insert").mockImplementation(((table: never) => {
        if (table !== (schema.loginEvents as unknown)) return insert(table)
        return {
          values: async (values: Record<string, unknown>) => {
            throw Object.assign(new Error(`Failed query: insert params: ${JSON.stringify(values)}`), {
              params: Object.values(values),
            })
          },
        }
      }) as never)
      const t = setup({ authDb: failing })
      const otp = await t.send()
      const logs = captureLogs()
      const res = await t.signIn(otp)
      expect(res.status).toBe(200)
      const userId = (await res.json()).user.id as string
      expect(await sessionsOf(userId)).toHaveLength(1)
      expect(await historyOf(userId)).toHaveLength(0)
      expect(logs()).toContain("ログイン履歴の記録に失敗しました")
      for (const secret of [t.ip, USER_AGENT, t.email]) expect(logs()).not.toContain(secret)
    })

    it("利用者を消すとログイン履歴と閲覧の記録も消え、ほかの利用者の行は残る", async () => {
      const [gone, kept] = [await newUser(), await newUser()]
      for (const id of [gone, kept]) {
        await addHistory(id, new Date())
        await addView(id, new Date())
      }
      await db.delete(schema.users).where(drizzle.eq(schema.users.id, gone))
      const count = async (table: string, id: string) =>
        (await client`SELECT id FROM ${client(table)} WHERE user_id = ${id}`).length
      for (const table of ["login_events", "auth_record_views"]) {
        expect(await count(table, gone)).toBe(0)
        expect(await count(table, kept)).toBe(1)
      }
    })
  })

  describe("期限の掃除", () => {
    const ago = (days: number) => new Date(Date.now() - days * DAY)

    it("期限を過ぎた記録だけが消える", async () => {
      const user = await newUser()
      await addHistory(user, ago(91))
      await addHistory(user, ago(89))
      await addView(user, ago(366))
      await addView(user, ago(364))
      const hash = `purge-${crypto.randomUUID()}`
      const ids = [31, 29].map((days) => ({ id: crypto.randomUUID(), days }))
      await db.insert(schema.otpEvents).values(
        ids.map(({ id, days }) => ({ id, emailHash: hash, ip: "x", ipHash: "h", kind: "sent", createdAt: ago(days) }))
      )
      // アドレスを変えた記録（#462）
      await db.insert(schema.emailChanges).values(
        [91, 89].map((days) => ({ id: crypto.randomUUID(), userId: user, previousEmailHash: hash, ip: "x", createdAt: ago(days) }))
      )
      await purge.purgeAuthRecords(db, new Date())

      const days = (rows: { createdAt: Date }[]) =>
        rows.map((r) => Math.round((Date.now() - r.createdAt.getTime()) / DAY))
      expect(days(await historyOf(user))).toEqual([89])
      expect(
        days(await db.select().from(schema.emailChanges).where(drizzle.eq(schema.emailChanges.userId, user)))
      ).toEqual([89])
      expect(
        days(await db.select().from(schema.authRecordViews).where(drizzle.eq(schema.authRecordViews.userId, user)))
      ).toEqual([364])
      expect(
        days(await db.select().from(schema.otpEvents).where(drizzle.eq(schema.otpEvents.emailHash, hash)))
      ).toEqual([29])
      await db.delete(schema.otpEvents).where(drizzle.eq(schema.otpEvents.emailHash, hash))
    })

    it("ログインで掃除が動き、期限の切れたセッションは消え、有効なセッションはそのまま使える", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      const expired = crypto.randomUUID()
      await db.insert(schema.authSessions).values({
        id: expired,
        token: expired,
        userId,
        expiresAt: new Date(Date.now() - 1000),
      })
      await setup().login()
      expect((await sessionsOf(userId)).map((s) => s.id)).not.toContain(expired)
      expect(await sessionsOf(userId)).toHaveLength(1)
      const res = await t.call("GET", "/get-session", { cookie })
      expect((await res.json()).user.id).toBe(userId)
    })

    it("途中でやめたパスキーの登録の行は、期限が切れた後の掃除で消える", async () => {
      const t = setup()
      const { cookie } = await t.login()
      const pending = async () =>
        (await db.select().from(schema.authVerifications)).filter((v) => v.value.includes(t.email))
      expect((await t.call("GET", "/passkey/generate-register-options", { cookie })).status).toBe(200)
      const [row] = await pending()
      expect(row).toBeDefined()
      // 期限の前の掃除では消えない
      await purge.purgeAuthRecords(db, new Date())
      expect((await pending()).map((v) => v.id)).toEqual([row.id])
      await db
        .update(schema.authVerifications)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(drizzle.eq(schema.authVerifications.id, row.id))
      await purge.purgeAuthRecords(db, new Date())
      expect(await pending()).toEqual([])
    })

    it("ログインがなくても sync.pull で掃除が動き、掃除に失敗しても sync.pull はいつもどおり応答する", async () => {
      const { db: appDb } = await import("@/infrastructure/db/drizzle/client")
      const { syncRouter } = await import("@/infrastructure/trpc/routers/sync")
      const user = await newUser()
      const caller = syncRouter.createCaller({ userId: user })
      await addHistory(user, ago(91))
      const remove = vi.spyOn(appDb, "delete")
      const page = await caller.pull({ protocolVersion: 4 })
      await vi.waitFor(async () => expect(await historyOf(user)).toHaveLength(0), { timeout: 10_000 })
      // 9 つの表の削除をすべて呼び終わるまで待つ（残りが、下の失敗する削除の回数に混ざらないように。
      // メールの招待は、対になる申し込みと一緒にトランザクションの中で消すので数えない）
      await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(9), { timeout: 10_000 })

      // 次の日。削除がすべて DB のエラーになる
      await addHistory(user, ago(91))
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + DAY })
      const logs = captureLogs()
      remove.mockClear()
      remove.mockImplementation((() => ({
        where: () => {
          const failed = Promise.reject(new Error("Failed query: delete"))
          return Object.assign(failed, { returning: () => failed })
        },
      })) as never)
      const next = await caller.pull({ protocolVersion: 4 })
      // 1 日たって最後に使った日時が進むので、期限で消す前の知らせの記録の削除（#299）が 1 つ加わる
      await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(10), { timeout: 10_000 })
      expect(next.changes).toEqual(page.changes)
      expect(next.memberships).toEqual(page.memberships)
      expect(logs()).toContain("の削除に失敗しました")
    })
  })

  describe("プロフィール画像", () => {
    it("画像の URL が入っている利用者でも、ログインとセッションの応答に画像の URL は入らない", async () => {
      const t = setup()
      await db.insert(schema.users).values(withEmailHash({ id: crypto.randomUUID(), email: t.email, image: IMAGE }))
      const { cookie, text } = await t.login()
      expect(text).not.toContain(IMAGE)
      const res = await t.call("GET", "/get-session", { cookie })
      const session = await res.text()
      expect(JSON.parse(session).user.email).toBe(t.email)
      expect(session).not.toContain(IMAGE)
    })

    it("グループのメンバーの一覧に画像の URL は入らない", async () => {
      const { identityRouter } = await import("@/infrastructure/trpc/routers/identity")
      const user = await newUser({ image: IMAGE })
      const groupId = crypto.randomUUID()
      await db.insert(schema.groups).values({ id: groupId, name: "家族", inviteCode: groupId.slice(0, 8).toUpperCase() })
      await db.insert(schema.groupMembers).values({ id: crypto.randomUUID(), groupId, userId: user, role: "owner" })
      const members = await identityRouter.createCaller({ userId: user }).getGroupMembers({ groupId })
      await db.delete(schema.groups).where(drizzle.eq(schema.groups.id, groupId))
      expect(members.map((m) => m.userId)).toEqual([user])
      expect(JSON.stringify(members)).not.toContain(IMAGE)
    })
  })
})
