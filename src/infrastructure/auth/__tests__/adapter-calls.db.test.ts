// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { createSoftAuthenticator } from "@/test/softAuthenticator"
import { emailLookupHash } from "@/infrastructure/crypto/emailLookup"
import { createKeyedHasher } from "@/infrastructure/crypto/keyedHash"
import { withEmailHash } from "@/test/userRows"

/**
 * Better Auth が DB の adapter に送る呼び出しを記録し、ユーザーの email を where の等号以外に使っていないことを確かめる
 * （#297 の段階 2 の 2.1。design の「リスク」）。users.email は暗号文になるので、並び・部分一致・IN などに使われると、
 * adapter を包む層（encryptingAdapter）で拾えない
 *
 * drizzleAdapter（包む層の内側）への呼び出しを記録する。包む層は email の where を id に置き換えるので、
 * 内側に email の where が来ないことも確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

interface AdapterCall {
  method: string
  model: string
  where?: { field: string; operator?: string; value: unknown }[]
  sortBy?: { field: string }
  data?: Record<string, unknown>
  dataKeys?: string[]
  updateKeys?: string[]
  select?: string[]
}

const recorded = vi.hoisted(() => ({ calls: [] as AdapterCall[] }))

vi.mock("better-auth/adapters/drizzle", async (importOriginal) => {
  const original = await importOriginal<typeof import("better-auth/adapters/drizzle")>()
  type Instance = Record<string, unknown>
  function record(method: string, args: Record<string, unknown> | undefined) {
    if (!args || typeof args !== "object" || typeof args.model !== "string") return
    recorded.calls.push({
      method,
      model: args.model,
      where: args.where as AdapterCall["where"],
      sortBy: args.sortBy as AdapterCall["sortBy"],
      data: args.data as AdapterCall["data"],
      dataKeys: args.data ? Object.keys(args.data as object) : undefined,
      updateKeys: args.update ? Object.keys(args.update as object) : undefined,
      select: args.select as string[] | undefined,
    })
  }
  function wrap(instance: Instance): Instance {
    return new Proxy(instance, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver)
        if (typeof value !== "function") return value
        if (prop === "transaction") {
          return (cb: (trx: Instance) => Promise<unknown>) =>
            (value as (cb: (trx: Instance) => Promise<unknown>) => Promise<unknown>).call(target, (trx) => cb(wrap(trx)))
        }
        return (...args: unknown[]) => {
          record(String(prop), args[0] as Record<string, unknown> | undefined)
          return (value as (...a: unknown[]) => unknown).apply(target, args)
        }
      },
    })
  }
  return {
    ...original,
    drizzleAdapter: ((...args: Parameters<typeof original.drizzleAdapter>) => {
      const factory = original.drizzleAdapter(...args)
      return (options: Parameters<typeof factory>[0]) => wrap(factory(options) as unknown as Instance)
    }) as typeof original.drizzleAdapter,
  }
})

type Schema = typeof import("@/infrastructure/db/drizzle/schema")

const ORIGIN = "http://localhost:3000"
const RP_ID = "localhost"

function mergeCookies(cookie: string, res: Response): string {
  const jar = new Map<string, string>()
  for (const part of cookie.split(";").map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf("=")
    jar.set(part.slice(0, i), part.slice(i + 1))
  }
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(";")
    const i = pair.indexOf("=")
    const name = pair.slice(0, i)
    const value = pair.slice(i + 1)
    if (/max-age=0/i.test(line) || value === "") jar.delete(name)
    else jar.set(name, value)
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ")
}

const USER_MODELS = new Set(["user", "users"])

describe.skipIf(!TEST_DB_URL)("Better Auth が adapter に送る呼び出し（実 DB）", () => {
  let client: import("postgres").Sql
  let db: import("drizzle-orm/postgres-js").PostgresJsDatabase<Schema>
  let schema: Schema
  let drizzle: typeof import("drizzle-orm")
  let server: typeof import("../server")
  let createAuthRouteHandler: typeof import("../route").createAuthRouteHandler
  let resolveAuthEnv: typeof import("../env").resolveAuthEnv
  let Repo: typeof import("@/modules/identity/infrastructure/OtpEventRepository").OtpEventRepository
  const userIds: string[] = []
  const ips: string[] = []

  beforeAll(async () => {
    const postgres = (await import("postgres")).default
    schema = await import("@/infrastructure/db/drizzle/schema")
    client = postgres(TEST_DB_URL!, { max: 10, prepare: false, onnotice: () => {} })
    db = (await import("drizzle-orm/postgres-js")).drizzle(client, { schema })
    drizzle = await import("drizzle-orm")
    server = await import("../server")
    createAuthRouteHandler = (await import("../route")).createAuthRouteHandler
    resolveAuthEnv = (await import("../env")).resolveAuthEnv
    Repo = (await import("@/modules/identity/infrastructure/OtpEventRepository")).OtpEventRepository
  })

  afterAll(async () => {
    if (!db) return
    if (userIds.length) await db.delete(schema.users).where(drizzle.inArray(schema.users.id, userIds))
    if (ips.length) {
      const hashIp = createKeyedHasher(resolveAuthEnv({}).otpEventHmacKey, "otpEventsIp")
      await db.delete(schema.otpEvents).where(drizzle.inArray(schema.otpEvents.ipHash, ips.map(hashIp)))
    }
    await client.end()
  })

  it("ログイン・パスキー・セッションの流れで、ユーザーの email は where の等号にだけ使い、内側には届かない", async () => {
    const env = { ...resolveAuthEnv({}), baseURL: ORIGIN, trustedOrigins: [ORIGIN], passkey: { rpID: RP_ID } }
    const mails: { to: string; otp: string }[] = []
    const auth = server.createAuth({
      db,
      env,
      emailSender: {
        async sendOtp({ to, otp }) {
          mails.push({ to, otp })
        },
        async sendNotice() {},
      },
      otpEvents: new Repo(db, env.otpEventHmacKey),
      verifyTurnstile: async () => true,
    })
    const route = createAuthRouteHandler({
      handle: (r) => auth.handler(r),
      trustedOrigins: () => env.trustedOrigins,
      passkeyEnabled: () => true,
    })
    const ip = "10.19.0.1"
    ips.push(ip)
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
    async function login(email: string) {
      expect((await call("POST", server.SEND_OTP_PATH, { body: { email, type: "sign-in" } })).status).toBe(200)
      const otp = [...mails].reverse().find((m) => m.to === email.toLowerCase())!.otp
      const res = await call("POST", server.SIGN_IN_OTP_PATH, { body: { email, otp } })
      expect(res.status).toBe(200)
      const userId = (await res.json()).user.id as string
      userIds.push(userId)
      return { cookie: mergeCookies("", res), userId }
    }

    recorded.calls.length = 0
    const email = `${crypto.randomUUID()}@example.com`
    // 新しいユーザー（作成）と、既存のユーザー（大文字を混ぜたアドレス。別のアドレスで先に作っておく）
    const existingEmail = `${crypto.randomUUID()}@example.com`
    const existingId = crypto.randomUUID()
    userIds.push(existingId)
    await db.insert(schema.users).values(withEmailHash({
      id: existingId,
      email: existingEmail,
      emailHash: emailLookupHash(existingEmail),
      name: "",
      emailVerifiedFlag: true,
    }))
    const again = await login(existingEmail.toUpperCase())
    expect(again.userId).toBe(existingId)
    await login(email)

    // パスキーの登録とログイン
    const authenticator = createSoftAuthenticator()
    const optionsRes = await call("GET", "/passkey/generate-register-options", { cookie: again.cookie })
    expect(optionsRes.status).toBe(200)
    const options = await optionsRes.json()
    const regCookie = mergeCookies(again.cookie, optionsRes)
    const regRes = await call("POST", "/passkey/verify-registration", {
      cookie: regCookie,
      body: { response: authenticator.register({ challenge: options.challenge, origin: ORIGIN, rpID: RP_ID }) },
    })
    expect(regRes.status).toBe(200)

    const authOptionsRes = await call("GET", "/passkey/generate-authenticate-options")
    expect(authOptionsRes.status).toBe(200)
    const authOptions = await authOptionsRes.json()
    const authRes = await call("POST", "/passkey/verify-authentication", {
      cookie: mergeCookies("", authOptionsRes),
      body: { response: authenticator.authenticate({ challenge: authOptions.challenge, origin: ORIGIN, rpID: RP_ID }) },
    })
    expect(authRes.status).toBe(200)
    const passkeyCookie = mergeCookies("", authRes)

    // セッションの取得・一覧・ログアウト
    expect((await call("GET", "/get-session", { cookie: passkeyCookie })).status).toBe(200)
    expect((await call("GET", "/passkey/list-user-passkeys", { cookie: passkeyCookie })).status).toBe(200)
    expect((await call("POST", "/sign-out", { cookie: passkeyCookie, body: {} })).status).toBe(200)

    const userCalls = recorded.calls.filter((c) => USER_MODELS.has(c.model))
    expect(userCalls.length).toBeGreaterThan(0)
    // 並び・select にも email を使わない
    for (const c of recorded.calls) {
      expect(c.sortBy?.field).not.toBe("email")
    }
    // 内側の adapter には、ユーザーの email の where が届かない（包む層が id に置き換える）
    const emailWheres = userCalls.flatMap((c) => (c.where ?? []).filter((w) => w.field === "email"))
    expect(emailWheres).toEqual([])
    // ユーザーを作るときは emailHash も書く
    const creates = userCalls.filter((c) => c.method === "create")
    expect(creates).toHaveLength(1)
    expect(creates[0].dataKeys).toEqual(expect.arrayContaining(["email", "emailHash"]))
    // ユーザーの更新で email を書き換えない（書き換えるなら emailHash も要る）
    for (const c of userCalls.filter((c) => c.method === "update" || c.method === "updateMany")) {
      expect(c.updateKeys ?? []).not.toContain("email")
    }

    // --- 認証の記録（#306 の design D1・リスク。Better Auth の更新で列の使い方が変わったら気づけるように） ---
    const HMAC_VALUE = /^[A-Za-z0-9_-]{43}$/
    const wheres = (calls: AdapterCall[]) => calls.flatMap((c) => c.where ?? [])
    const of = (...models: string[]) => recorded.calls.filter((c) => models.includes(c.model))

    // セッション: IP と User-Agent は作るときだけ書き、検索・並び・更新に使わない
    const sessionCalls = of("session", "authSessions")
    expect(sessionCalls.filter((c) => c.method === "create").length).toBeGreaterThan(0)
    for (const c of sessionCalls) {
      for (const field of ["ipAddress", "userAgent"]) {
        expect((c.where ?? []).map((w) => w.field)).not.toContain(field)
        expect(c.sortBy?.field).not.toBe(field)
        expect(c.updateKeys ?? []).not.toContain(field)
      }
    }

    // 検証: 識別子はいつも HMAC で書く。value は検索に使わない
    const verificationCalls = of("verification", "authVerifications")
    const verificationCreates = verificationCalls.filter((c) => c.method === "create")
    expect(verificationCreates.length).toBeGreaterThan(0)
    for (const c of verificationCreates) expect(c.data?.identifier).toMatch(HMAC_VALUE)
    expect(wheres(verificationCalls).map((w) => w.field)).not.toContain("value")
    const identifierWheres = wheres(verificationCalls).filter((w) => w.field === "identifier")
    expect(identifierWheres.length).toBeGreaterThan(0)
    for (const w of identifierWheres) expect(w.operator ?? "eq").toBe("eq")
    // コードの送信からログインまでと、パスキーの登録・ログインの where に、メールアドレスは出ない（どのモデルでも）
    for (const w of wheres(recorded.calls)) expect(String(w.value)).not.toContain("@")

    // 回数制限: key は等号だけで、内側に届くのは HMAC だけ
    const rateLimitCalls = of("rateLimit", "rateLimits")
    const rateLimitKeys = wheres(rateLimitCalls).filter((w) => w.field === "key")
    expect(rateLimitKeys.length).toBeGreaterThan(0)
    for (const w of rateLimitKeys) {
      expect(w.operator ?? "eq").toBe("eq")
      expect(w.value).toMatch(HMAC_VALUE)
    }
    for (const c of rateLimitCalls) {
      if (c.data) expect(c.data.key).toMatch(HMAC_VALUE)
      expect(c.updateKeys ?? []).not.toContain("key")
    }
  })
})
