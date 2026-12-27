// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { emailLookupHash } from "@/infrastructure/crypto/emailLookup"
import { createSoftAuthenticator } from "@/test/softAuthenticator"

/**
 * アドレスの変更（#462 の design D3・D4）とログインの重なりを、認証の route を通して実 DB で確かめる。
 * 変更そのものは emailChange.router.db.test.ts
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

type Schema = typeof import("@/infrastructure/db/drizzle/schema")
type Db = import("drizzle-orm/postgres-js").PostgresJsDatabase<Schema>
type Repository =
  import("@/modules/identity/infrastructure/repositories/DrizzleEmailChangeRepository").DrizzleEmailChangeRepository

const ORIGIN = "http://localhost:3000"
const RP_ID = "localhost"

const wrong = (code: string) => (code === "000000" ? "000001" : "000000")

function cookiesOf(res: Response, before = ""): string {
  const jar = new Map(
    before
      .split("; ")
      .filter(Boolean)
      .map((pair) => [pair.slice(0, pair.indexOf("=")), pair] as const)
  )
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(";")
    jar.set(pair.slice(0, pair.indexOf("=")), pair)
  }
  return [...jar.values()].join("; ")
}

describe.skipIf(!TEST_DB_URL)("アドレスの変更とログイン（実 DB）", () => {
  let client: import("postgres").Sql
  let db: Db
  let schema: Schema
  let drizzle: typeof import("drizzle-orm")
  let server: typeof import("../server")
  let createAuthRouteHandler: typeof import("../route").createAuthRouteHandler
  let resolveAuthEnv: typeof import("../env").resolveAuthEnv
  let Otp: typeof import("@/modules/identity/infrastructure/OtpEventRepository").OtpEventRepository
  let repository: Repository
  const emails: string[] = []

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    const postgres = (await import("postgres")).default
    schema = await import("@/infrastructure/db/drizzle/schema")
    drizzle = await import("drizzle-orm")
    client = postgres(TEST_DB_URL!, { max: 5, prepare: false, onnotice: () => {} })
    db = (await import("drizzle-orm/postgres-js")).drizzle(client, { schema })
    server = await import("../server")
    createAuthRouteHandler = (await import("../route")).createAuthRouteHandler
    resolveAuthEnv = (await import("../env")).resolveAuthEnv
    Otp = (await import("@/modules/identity/infrastructure/OtpEventRepository")).OtpEventRepository
    const { createOtpIdentifiers } = await import("../otpIdentifier")
    const { createEmailChangeCodeHasher } = await import("../emailChangeMail")
    const { DrizzleEmailChangeRepository } = await import(
      "@/modules/identity/infrastructure/repositories/DrizzleEmailChangeRepository"
    )
    const env = resolveAuthEnv({})
    repository = new DrizzleEmailChangeRepository(db as never, {
      identifiers: createOtpIdentifiers(env.otpEventHmacKey),
      hashCode: createEmailChangeCodeHasher(env.secret),
    })
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })
  afterAll(async () => {
    if (!db) return
    const otp = new Otp(db as never, resolveAuthEnv({}).otpEventHmacKey)
    const { inArray } = drizzle
    await db.delete(schema.users).where(inArray(schema.users.emailHash, emails.map((email) => emailLookupHash(email)!)))
    await db.delete(schema.otpEvents).where(inArray(schema.otpEvents.emailHash, emails.map((email) => otp.hashEmail(email))))
    await client.end()
  })

  const address = () => {
    const email = `${crypto.randomUUID()}@example.com`
    emails.push(email)
    return email
  }

  // 10.62.* は、ほかの db テストのファイルと重ならない範囲
  let ipSeq = 0

  function setup(authDb: Db = db) {
    const ip = `10.62.0.${++ipSeq}`
    const env = { ...resolveAuthEnv({}), baseURL: ORIGIN, trustedOrigins: [ORIGIN], passkey: { rpID: RP_ID } }
    const codes: string[] = []
    const auth = server.createAuth({
      db: authDb as never,
      env,
      emailSender: {
        async sendOtp({ otp }) {
          codes.push(otp)
        },
        async sendNotice() {},
      },
      otpEvents: new Otp(db as never, env.otpEventHmacKey),
      verifyTurnstile: async () => true,
    })
    const route = createAuthRouteHandler({
      handle: (request) => auth.handler(request),
      trustedOrigins: () => env.trustedOrigins,
      passkeyEnabled: () => true,
    })
    const call = (method: string, path: string, { body, cookie }: { body?: unknown; cookie?: string } = {}) =>
      route(
        new Request(`${ORIGIN}/api/auth${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
            "x-real-ip": ip,
            "x-turnstile-token": "ok",
            ...(cookie ? { cookie } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
      )
    async function send(email: string): Promise<string> {
      const res = await call("POST", server.SEND_OTP_PATH, { body: { email, type: "sign-in" } })
      expect(res.status).toBe(200)
      return codes.at(-1)!
    }
    const signIn = (email: string, otp: string) => call("POST", server.SIGN_IN_OTP_PATH, { body: { email, otp } })
    async function login(email: string) {
      const res = await signIn(email, await send(email))
      expect(res.status).toBe(200)
      const userId = (await res.clone().json()).user.id as string
      const [session] = await sessionsOf(userId)
      return { cookie: cookiesOf(res), userId, sessionId: session.id }
    }
    const currentUser = async (cookie: string) =>
      ((await (await call("GET", "/get-session", { cookie })).json()) as { user: { id: string; email: string } } | null)?.user
    return { call, send, signIn, login, currentUser }
  }

  const sessionsOf = (userId: string) =>
    db
      .select()
      .from(schema.authSessions)
      .where(drizzle.eq(schema.authSessions.userId, userId))
      .orderBy(drizzle.desc(schema.authSessions.createdAt))
  const usersAt = async (email: string) =>
    (
      await db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(drizzle.eq(schema.users.emailHash, emailLookupHash(email)!))
    ).map(({ id }) => id)
  type Requester = { userId: string; sessionId: string }
  async function begin({ userId, sessionId }: Requester, newEmail: string): Promise<string> {
    const options = { now: new Date(), checkLimits: async () => "send" as const }
    return (await repository.begin({ userId, sessionId, newEmail }, options))!
  }
  const confirm = ({ userId, sessionId }: Requester, newEmail: string, code: string) =>
    repository.confirm({ userId, sessionId, newEmail, code, ip: "10.62.1.1" }, new Date())
  async function change(who: Requester, newEmail: string): Promise<void> {
    await confirm(who, newEmail, await begin(who, newEmail))
  }

  it("変えた後は、新しいアドレスのコードでも、前に登録したパスキーでも、同じ利用者でログインできる", async () => {
    const [before, after] = [address(), address()]
    const t = setup()
    const me = await t.login(before)
    const authenticator = createSoftAuthenticator()
    const optionsRes = await t.call("GET", "/passkey/generate-register-options", { cookie: me.cookie })
    const registered = await t.call("POST", "/passkey/verify-registration", {
      cookie: cookiesOf(optionsRes, me.cookie),
      body: {
        response: authenticator.register({ challenge: (await optionsRes.json()).challenge, origin: ORIGIN, rpID: RP_ID }),
      },
    })
    expect(registered.status).toBe(200)

    await change(me, after)
    // この端末はログインしたままで、新しいアドレスが見える
    expect(await t.currentUser(me.cookie)).toMatchObject({ id: me.userId, email: after })

    expect((await setup().login(after)).userId).toBe(me.userId)
    const authRes = await t.call("GET", "/passkey/generate-authenticate-options")
    const signedIn = await t.call("POST", "/passkey/verify-authentication", {
      cookie: cookiesOf(authRes),
      body: {
        response: authenticator.authenticate({ challenge: (await authRes.json()).challenge, origin: ORIGIN, rpID: RP_ID }),
      },
    })
    expect(signedIn.status).toBe(200)
    expect(await t.currentUser(cookiesOf(signedIn))).toMatchObject({ id: me.userId })
  })

  it("前のアドレスの未使用のコードではログインできず、新しい利用者も作られず、ほかの端末はログアウトする", async () => {
    const [before, after] = [address(), address()]
    const [phone, tablet, thief] = [setup(), setup(), setup()]
    const other = await tablet.login(before)
    // 同じアドレスへの送信は 60 秒空けるので、前の送信の記録を外す
    await forgetSends(before)
    const me = await phone.login(before)
    await forgetSends(before)
    const unused = await thief.send(before)

    await change(me, after)
    const res = await thief.signIn(before, unused)
    expect(res.status).not.toBe(200)
    expect(await usersAt(before)).toEqual([])
    expect(await tablet.currentUser(other.cookie)).toBeUndefined()
    expect((await sessionsOf(me.userId)).map(({ id }) => id)).toEqual([me.sessionId])
  })

  it("コードが合った後、セッションができる前に変更が終わったら、そのログインのセッションは残らない", async () => {
    const [before, after] = [address(), address()]
    const me = await setup().login(before)
    await forgetSends(before)

    // セッションの行を入れる直前に、変更を最後まで終わらせる
    let changes = 0
    const racing = new Proxy(db, {
      get(target, key) {
        const value = Reflect.get(target, key, target)
        if (key !== "insert") return typeof value === "function" ? value.bind(target) : value
        return (table: typeof schema.authSessions) => {
          if ((table as unknown) !== schema.authSessions) return target.insert(table)
          return {
            values: (row: typeof schema.authSessions.$inferInsert) => ({
              returning: async () => {
                changes++
                await change(me, after)
                return target.insert(table).values(row).returning()
              },
            }),
          }
        }
      },
    })
    const late = setup(racing)
    const res = await late.signIn(before, await late.send(before))

    expect(changes).toBe(1)
    expect(res.status).toBe(400)
    // 期限切れのコードと同じ応答で、使えるセッションの cookie は付かない
    expect(await res.clone().json()).toMatchObject({ code: "OTP_EXPIRED" })
    expect(await late.currentUser(cookiesOf(res))).toBeUndefined()
    expect((await sessionsOf(me.userId)).map(({ id }) => id)).toEqual([me.sessionId])
    // 残らなかったログインは、履歴にも残さない
    const history = await db.select().from(schema.loginEvents).where(drizzle.eq(schema.loginEvents.userId, me.userId))
    expect(history).toHaveLength(1)
  })

  it("ログインのコードと変更のコードは、互いに使えない", async () => {
    const [before, after] = [address(), address()]
    const me = await setup().login(before)
    const t = setup()
    const signInCode = await t.send(after)
    const changeCode = await begin(me, after)
    await expect(confirm(me, after, signInCode)).rejects.toMatchObject({ message: "EMAIL_CHANGE_INVALID_CODE" })
    expect((await t.signIn(after, changeCode)).status).not.toBe(200)
    expect(await usersAt(after)).toEqual([])
    expect(await usersAt(before)).toEqual([me.userId])
  })

  it("変更のコードを送っても、ログインのコードをまちがえた回数は減らない", async () => {
    const [before, after] = [address(), address()]
    const me = await setup().login(before)
    const t = setup()
    const code = await t.send(after)
    for (let i = 0; i < 3; i++) expect((await t.signIn(after, wrong(code))).status).not.toBe(200)
    await begin(me, after)
    expect((await t.signIn(after, code)).status).not.toBe(200)
    expect(await usersAt(after)).toEqual([])
  })

  /** 送信と照合の記録を外す（60 秒の間隔を待たずに、同じアドレスで続けて送るため） */
  async function forgetSends(email: string): Promise<void> {
    const otp = new Otp(db as never, resolveAuthEnv({}).otpEventHmacKey)
    await db.delete(schema.otpEvents).where(drizzle.eq(schema.otpEvents.emailHash, otp.hashEmail(email)))
  }
})
