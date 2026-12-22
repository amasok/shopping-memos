// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { emailLookupHash } from "@/infrastructure/crypto/emailLookup"
import { createKeyedHasher } from "@/infrastructure/crypto/keyedHash"
import { createSoftAuthenticator } from "@/test/softAuthenticator"

/**
 * #306 段階 1 の移行の間を壊しにいくテスト（認証の route を通して実 DB で確かめる）
 * - 平文の行・復号できない行・書き戻しの後でも、ログアウトできて 500 にならない
 * - 切り替えの前に始めた操作を続けられる
 * - DB のエラーのログと応答に、メールアドレス・IP・User-Agent が出ない
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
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
const USER_AGENT = "AttackBrowser/9.9"
/** 暗号文の形だが、ない版の鍵なので復号できない */
const BROKEN = `s1.9.${"A".repeat(60)}`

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

/** console の出力を全部つなげる */
function captureConsole() {
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => {})
  )
  return {
    text: () =>
      spies
        .flatMap((s) => s.mock.calls.flat())
        .map((a) => (a instanceof Error ? `${a.stack} ${JSON.stringify(a)}` : typeof a === "string" ? a : JSON.stringify(a)))
        .join("\n"),
    restore: () => spies.forEach((s) => s.mockRestore()),
  }
}

describe.skipIf(!TEST_DB_URL)("認証の記録の移行の間の攻撃（実 DB）", () => {
  let client: import("postgres").Sql
  let db: import("drizzle-orm/postgres-js").PostgresJsDatabase<Schema>
  let schema: Schema
  let drizzle: typeof import("drizzle-orm")
  let server: typeof import("../server")
  let createAuthRouteHandler: typeof import("../route").createAuthRouteHandler
  let createContext: typeof import("@/infrastructure/trpc/server").createContext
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

  function setup({ authDb = db } = {}) {
    const env = { ...resolveAuthEnv({}), baseURL: ORIGIN, trustedOrigins: [ORIGIN], passkey: { rpID: RP_ID } }
    const mails: string[] = []
    const repo = new Repo(authDb, env.otpEventHmacKey)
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
    current.auth = auth
    const route = createAuthRouteHandler({
      handle: (r) => auth.handler(r),
      trustedOrigins: () => env.trustedOrigins,
      passkeyEnabled: () => true,
    })
    // ほかの db テストのファイルと重ならない
    const ip = `10.23.0.${++ipSeq}`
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
    const send = () => call("POST", server.SEND_OTP_PATH, { body: { email, type: "sign-in" } })
    const signIn = (otp: string, userAgent?: string) =>
      call("POST", server.SIGN_IN_OTP_PATH, { body: { email, otp }, userAgent })
    const lastOtp = () => mails.at(-1)!

    async function login(userAgent?: string) {
      expect((await send()).status).toBe(200)
      const res = await signIn(lastOtp(), userAgent)
      expect(res.status).toBe(200)
      return { cookie: mergeCookies("", res), userId: (await res.json()).user.id as string }
    }

    const userIdOf = async (cookie: string) =>
      (await createContext({ req: new Request(`${ORIGIN}/api/trpc/x`, { headers: { cookie } }) })).userId

    return { env, repo, mails, ip, email, call, send, signIn, lastOtp, login, userIdOf }
  }

  async function sessionCount(userId: string): Promise<number> {
    const [row] = await client`SELECT count(*)::int AS n FROM auth_sessions WHERE user_id = ${userId}`
    return row.n as number
  }

  const makeSessionsPlain = (userId: string, ip: string) =>
    client`UPDATE auth_sessions SET ip_address = ${ip}, user_agent = ${USER_AGENT} WHERE user_id = ${userId}`

  describe("ログアウト", () => {
    it("切り替えの前の平文のセッションで、ログアウトできる", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      await makeSessionsPlain(userId, t.ip)
      expect((await t.call("POST", "/sign-out", { body: {}, cookie })).status).toBe(200)
      expect(await sessionCount(userId)).toBe(0)
      expect(await t.userIdOf(cookie)).toBeFalsy()
    })

    it("平文と暗号文のセッションが混ざる利用者も、すべての端末からログアウトできる", async () => {
      const t = setup()
      const a = await t.login()
      await makeSessionsPlain(a.userId, t.ip)
      // 再送の間隔（60 秒）を超えたことにする
      await client`UPDATE otp_events SET created_at = created_at - interval '2 minutes' WHERE email_hash = ${t.repo.hashEmail(t.email)}`
      const b = await t.login()
      expect(await sessionCount(a.userId)).toBe(2)
      expect((await t.call("POST", "/revoke-sessions", { body: {}, cookie: b.cookie })).status).toBe(200)
      expect(await sessionCount(a.userId)).toBe(0)
    })

    it("別の端末に復号できない行があっても、この端末はすべての端末からログアウトできる", async () => {
      const t = setup()
      const a = await t.login()
      await client`UPDATE auth_sessions SET user_agent = ${BROKEN} WHERE user_id = ${a.userId}`
      await client`UPDATE otp_events SET created_at = created_at - interval '2 minutes' WHERE email_hash = ${t.repo.hashEmail(t.email)}`
      const logs = captureConsole()
      try {
        const b = await t.login()
        expect((await t.call("GET", "/get-session", { cookie: b.cookie })).status).toBe(200)
        expect((await t.call("POST", "/revoke-sessions", { body: {}, cookie: b.cookie })).status).toBe(200)
        expect(await sessionCount(a.userId)).toBe(0)
      } finally {
        logs.restore()
      }
    })

    it("復号できないセッションのエラーの応答とログに、値・トークン・IP は出ない", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      await client`UPDATE auth_sessions SET user_agent = ${BROKEN}, ip_address = ${t.ip} WHERE user_id = ${userId}`
      const [{ token }] = await client`SELECT token FROM auth_sessions WHERE user_id = ${userId}`
      const logs = captureConsole()
      try {
        const res = await t.call("GET", "/get-session", { cookie })
        const out = `${await res.text()}\n${logs.text()}`
        for (const secret of [BROKEN, token as string, t.ip, t.email]) expect(out).not.toContain(secret)
      } finally {
        logs.restore()
      }
    })
  })

  describe("利用者が決められる User-Agent", () => {
    it.each([
      ["暗号文の形", BROKEN],
      ["長い文字列", `UA ${"x".repeat(20_000)}`],
      ["SQL とタグの断片", `'); DROP TABLE auth_sessions;-- <script>`],
    ])("%s の User-Agent でログインしても、そのまま読めてログインが続く", async (_label, userAgent) => {
      const t = setup()
      const { cookie, userId } = await t.login(userAgent)
      const res = await t.call("GET", "/get-session", { cookie })
      expect(res.status).toBe(200)
      expect((await res.json()).session.userAgent).toBe(userAgent)
      const [raw] = await client`SELECT user_agent FROM auth_sessions WHERE user_id = ${userId}`
      expect(raw.user_agent).not.toBe(userAgent)
    })
  })

  describe("書き戻し（encrypt）の後", () => {
    it("平文だったセッションと、切り替えの前に送ったコードが、暗号文になった後も使える", async () => {
      const { decodeEncryptedValue, encodeEncryptedValue } = await import("@/infrastructure/db/drizzle/encryptedText")
      const t = setup()
      const { cookie, userId } = await t.login()
      await makeSessionsPlain(userId, t.ip)
      await client`UPDATE otp_events SET created_at = created_at - interval '2 minutes' WHERE email_hash = ${t.repo.hashEmail(t.email)}`
      await t.send()
      const identifier = createKeyedHasher(t.env.otpEventHmacKey, "authVerificationIdentifier")(`sign-in-otp-${t.email}`)
      const value = `${await server.createOtpHasher(t.env.secret)(t.lastOtp())}:0`
      await client`UPDATE auth_verifications SET identifier = ${`sign-in-otp-${t.email}`}, value = ${value} WHERE identifier = ${identifier}`

      // ほかのテストのファイルの行を書き換えないように、この 2 行だけを書き戻しと同じ形にする
      const enc = (v: string, table: string, column: string) => encodeEncryptedValue(v, { table, column })
      await client`UPDATE auth_sessions SET ip_address = ${enc(t.ip, "auth_sessions", "ip_address")},
        user_agent = ${enc(USER_AGENT, "auth_sessions", "user_agent")} WHERE user_id = ${userId}`
      await client`UPDATE auth_verifications SET value = ${enc(value, "auth_verifications", "value")}
        WHERE identifier = ${`sign-in-otp-${t.email}`}`
      const [raw] = await client`SELECT ip_address FROM auth_sessions WHERE user_id = ${userId}`
      expect(decodeEncryptedValue(raw.ip_address, { table: "auth_sessions", column: "ip_address" })).toBe(t.ip)

      expect((await t.call("GET", "/get-session", { cookie })).status).toBe(200)
      expect((await t.signIn(t.lastOtp())).status).toBe(200)
    })
  })

  describe("切り替えの前に始めたパスキーの操作", () => {
    /** パスキーのチャレンジの行を、切り替えの前の形（平文の identifier と value）にする */
    async function makeLegacyChallenge(t: ReturnType<typeof setup>, optionsRes: Response) {
      const cookie = optionsRes.headers.getSetCookie().find((c) => c.includes("passkey"))!
      const signed = decodeURIComponent(cookie.split(";")[0].slice(cookie.indexOf("=") + 1))
      const token = signed.slice(0, signed.lastIndexOf("."))
      const hashed = createKeyedHasher(t.env.otpEventHmacKey, "authVerificationIdentifier")(token)
      const [row] = await db
        .select({ value: schema.authVerifications.value })
        .from(schema.authVerifications)
        .where(drizzle.eq(schema.authVerifications.identifier, hashed))
      await client`UPDATE auth_verifications SET identifier = ${token}, value = ${row.value} WHERE identifier = ${hashed}`
    }

    it("平文のチャレンジで、登録とパスキーのログインを完了できる", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      const authenticator = createSoftAuthenticator()

      const regRes = await t.call("GET", "/passkey/generate-register-options", { cookie })
      expect(regRes.status).toBe(200)
      const regOptions = await regRes.json()
      await makeLegacyChallenge(t, regRes)
      const verified = await t.call("POST", "/passkey/verify-registration", {
        cookie: mergeCookies(cookie, regRes),
        body: { response: authenticator.register({ challenge: regOptions.challenge, origin: ORIGIN, rpID: RP_ID }) },
      })
      expect(verified.status).toBe(200)

      const authRes = await t.call("GET", "/passkey/generate-authenticate-options")
      expect(authRes.status).toBe(200)
      const authOptions = await authRes.json()
      await makeLegacyChallenge(t, authRes)
      const signedIn = await t.call("POST", "/passkey/verify-authentication", {
        cookie: mergeCookies("", authRes),
        body: { response: authenticator.authenticate({ challenge: authOptions.challenge, origin: ORIGIN, rpID: RP_ID }) },
      })
      expect(signedIn.status).toBe(200)
      expect(await sessionCount(userId)).toBe(2)
    })
  })

  describe("検証の表の識別子", () => {
    it("コードを送った後の検証の表には、sign-in-otp- の文字列も残らない", async () => {
      const t = setup()
      await t.send()
      const rows = await client`SELECT row_to_json(v)::text AS row FROM auth_verifications v
        WHERE identifier = ${createKeyedHasher(t.env.otpEventHmacKey, "authVerificationIdentifier")(`sign-in-otp-${t.email}`)}`
      expect(rows).toHaveLength(1)
      const all = await client`SELECT identifier FROM auth_verifications WHERE identifier = ${`sign-in-otp-${t.email}`}`
      expect(all).toHaveLength(0)
      expect(rows[0].row).not.toContain("sign-in-otp-")
    })
  })

  describe("切り替えをまたいだ送り直し", () => {
    it("送り直した新しいコードでログインした後は、切り替えの前の古いコードは使えない", async () => {
      const t = setup()
      await t.send()
      const oldOtp = t.lastOtp()
      // 切り替えの前のコードが書いた行（平文の identifier と value）にする
      const identifier = createKeyedHasher(t.env.otpEventHmacKey, "authVerificationIdentifier")(`sign-in-otp-${t.email}`)
      const value = `${await server.createOtpHasher(t.env.secret)(oldOtp)}:0`
      await client`UPDATE auth_verifications SET identifier = ${`sign-in-otp-${t.email}`}, value = ${value}
        WHERE identifier = ${identifier}`
      // 再送の間隔を超えてから送り直す
      await client`UPDATE otp_events SET created_at = created_at - interval '2 minutes' WHERE email_hash = ${t.repo.hashEmail(t.email)}`
      await t.send()
      const newOtp = t.lastOtp()
      expect((await t.signIn(newOtp)).status).toBe(200)
      // 同じ数字になった場合も、使ったコードなので通らない
      expect((await t.signIn(oldOtp)).status).not.toBe(200)
    })
  })

  describe("DB のエラー", () => {
    it("平文の IP を条件に持つ読み出しが失敗しても、応答とログに IP は出ない", async () => {
      const postgres = (await import("postgres")).default
      const slow = postgres(TEST_DB_URL!, {
        max: 2,
        prepare: false,
        onnotice: () => {},
        connection: { statement_timeout: 300 },
      })
      const ok = setup()
      await ok.send()
      const otp = ok.lastOtp()
      const slowDb = (await import("drizzle-orm/postgres-js")).drizzle(slow, { schema })
      const t = setup({ authDb: slowDb })
      const logs = captureConsole()
      try {
        let res!: Response
        // 照合の記録の読み出し（移行の間の条件で、平文の IP が params に入る）を時間切れにする
        await client.begin(async (tx) => {
          await tx`LOCK TABLE otp_events IN ACCESS EXCLUSIVE MODE`
          res = await t.call("POST", server.SIGN_IN_OTP_PATH, { body: { email: ok.email, otp } })
        })
        expect(res.status).toBe(500)
        const out = `${await res.text()}\n${logs.text()}`
        expect(out).toContain("[auth]")
        for (const secret of [ok.email, t.ip, USER_AGENT, otp]) expect(out).not.toContain(secret)
      } finally {
        logs.restore()
        await slow.end()
      }
    })

    it("書き込みが失敗しても、応答とログにメールアドレス・IP・User-Agent・コードは出ない", async () => {
      const postgres = (await import("postgres")).default
      const readOnly = postgres(TEST_DB_URL!, {
        max: 2,
        prepare: false,
        onnotice: () => {},
        connection: { default_transaction_read_only: true },
      })
      const ok = setup()
      await ok.send()
      const otp = ok.lastOtp()
      const readOnlyDb = (await import("drizzle-orm/postgres-js")).drizzle(readOnly, { schema })
      const t = setup({ authDb: readOnlyDb })
      const logs = captureConsole()
      try {
        const sent = await t.send()
        expect(sent.status).toBe(500)
        // 前の auth が送ったコードの照合も、書き込めない DB で失敗させる
        const verified = await t.call("POST", server.SIGN_IN_OTP_PATH, { body: { email: ok.email, otp } })
        expect(verified.status).toBe(500)
        const out = `${await sent.text()}\n${await verified.text()}\n${logs.text()}`
        expect(out).toContain("[auth]")
        for (const secret of [t.email, ok.email, t.ip, USER_AGENT, otp]) expect(out).not.toContain(secret)
      } finally {
        logs.restore()
        await readOnly.end()
      }
    })
  })
})
