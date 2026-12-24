// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { emailLookupHash } from "@/infrastructure/crypto/emailLookup"
import { createKeyedHasher } from "@/infrastructure/crypto/keyedHash"
import { waitUntilBlocked } from "@/test/dbRace"
import { createSoftAuthenticator, type SoftAuthenticator } from "@/test/softAuthenticator"

/**
 * パスキーの登録・ログイン・一覧・削除・通知・上限（#61 A5 3.2〜3.5）を、認証の route と Better Auth を通して実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 * WebAuthn の応答は src/test/softAuthenticator.ts（P-256 の鍵で組み立てる）で作る
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

type Schema = typeof import("@/infrastructure/db/drizzle/schema")

const ORIGIN = "http://localhost:3000"
const PREVIEW_ORIGIN = "https://preview.example.com"
const RP_ID = "localhost"
const MIN = 60 * 1000

/** Set-Cookie を Cookie のヘッダに足す（同じ名前は置き換える。Max-Age=0 は消す） */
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

function setsSessionCookie(res: Response): boolean {
  return res.headers.getSetCookie().some((line) => /session_token=[^;]+/.test(line) && !/max-age=0/i.test(line))
}

describe.skipIf(!TEST_DB_URL)("パスキー（実 DB）", () => {
  let client: import("postgres").Sql
  let db: import("drizzle-orm/postgres-js").PostgresJsDatabase<Schema>
  let schema: Schema
  let drizzle: typeof import("drizzle-orm")
  let server: typeof import("../server")
  let createAuthRouteHandler: typeof import("../route").createAuthRouteHandler
  let resolveAuthEnv: typeof import("../env").resolveAuthEnv
  let Repo: typeof import("@/modules/identity/infrastructure/OtpEventRepository").OtpEventRepository
  const emails: string[] = []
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
    if (emails.length) {
      await db.delete(schema.users).where(drizzle.inArray(schema.users.emailHash, emails.map((e) => emailLookupHash(e)!)))
      const repo = new Repo(db, resolveAuthEnv({}).otpEventHmacKey)
      await db
        .delete(schema.otpEvents)
        .where(drizzle.inArray(schema.otpEvents.emailHash, emails.map((e) => repo.hashEmail(e))))
    }
    if (ips.length) {
      const hashIp = createKeyedHasher(resolveAuthEnv({}).otpEventHmacKey, "otpEventsIp")
      await db.delete(schema.otpEvents).where(drizzle.inArray(schema.otpEvents.ipHash, ips.map(hashIp)))
    }
    await client.end()
  })

  let ipSeq = 0
  function newIp(): string {
    ipSeq++
    // ほかの db テストのファイル（10.11.*・10.12.*）と重ならない
    const ip = `10.13.${Math.floor(ipSeq / 250)}.${(ipSeq % 250) + 1}`
    ips.push(ip)
    return ip
  }
  function newEmail(): string {
    const email = `${crypto.randomUUID()}@example.com`
    emails.push(email)
    return email
  }

  function setup({ failNotice = false }: { failNotice?: boolean } = {}) {
    const base = resolveAuthEnv({})
    const env = {
      ...base,
      baseURL: ORIGIN,
      // Preview のホストを BETTER_AUTH_TRUSTED_ORIGINS に入れたサーバー（パスキーはこのオリジンを受け付けない）
      trustedOrigins: [ORIGIN, PREVIEW_ORIGIN],
      passkey: { rpID: RP_ID },
    }
    const mails: { to: string; otp: string }[] = []
    const notices: { to: string; kind: string; passkeyName?: string }[] = []
    let clock = Date.now()
    const repo = new Repo(db, env.otpEventHmacKey)
    const auth = server.createAuth({
      db,
      env,
      emailSender: {
        async sendOtp({ to, otp }) {
          mails.push({ to, otp })
        },
        async sendNotice({ to, notice }) {
          if (failNotice) throw new Error("send failed")
          notices.push({ to, kind: notice.kind, ...("passkeyName" in notice ? { passkeyName: notice.passkeyName } : {}) })
        },
      },
      otpEvents: repo,
      verifyTurnstile: async () => true,
      now: () => new Date(clock),
    })
    const route = createAuthRouteHandler({
      handle: (r) => auth.handler(r),
      trustedOrigins: () => env.trustedOrigins,
      passkeyEnabled: () => true,
    })
    const defaultIp = newIp()

    const call = (
      method: string,
      path: string,
      { body, cookie, ip = defaultIp, origin = ORIGIN }: { body?: unknown; cookie?: string; ip?: string; origin?: string } = {}
    ) =>
      route(
        new Request(`${ORIGIN}/api/auth${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            origin,
            "x-real-ip": ip,
            "x-turnstile-token": "ok",
            ...(cookie ? { cookie } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
      )

    async function login(email = newEmail(), ip = defaultIp): Promise<{ cookie: string; userId: string; email: string }> {
      expect((await call("POST", server.SEND_OTP_PATH, { body: { email, type: "sign-in" }, ip })).status).toBe(200)
      const otp = [...mails].reverse().find((m) => m.to === email)!.otp
      const res = await call("POST", server.SIGN_IN_OTP_PATH, { body: { email, otp }, ip })
      expect(res.status).toBe(200)
      return { cookie: mergeCookies("", res), userId: (await res.json()).user.id, email }
    }

    async function registerOptions(cookie: string | undefined, query = "", ip = defaultIp) {
      const res = await call("GET", `/passkey/generate-register-options${query}`, { cookie, ip })
      const json = await res.json().catch(() => null)
      return { res, json, cookie: mergeCookies(cookie ?? "", res) }
    }

    /** 登録のオプションを取り、応答を組み立てて登録の確認を呼ぶ */
    async function register(
      cookie: string,
      authenticator: SoftAuthenticator = createSoftAuthenticator(),
      opts: { name?: string; uv?: boolean; clientOrigin?: string; createSession?: boolean; ip?: string } = {}
    ) {
      const options = await registerOptions(cookie, "", opts.ip)
      if (options.res.status !== 200) return { res: options.res, authenticator, cookie }
      const response = authenticator.register({
        challenge: options.json.challenge,
        origin: opts.clientOrigin ?? ORIGIN,
        rpID: RP_ID,
        uv: opts.uv,
      })
      const res = await call("POST", "/passkey/verify-registration", {
        cookie: options.cookie,
        ip: opts.ip,
        body: {
          response,
          ...(opts.name !== undefined ? { name: opts.name } : {}),
          ...(opts.createSession ? { createSession: true } : {}),
        },
      })
      return { res, authenticator, cookie: options.cookie }
    }

    /** 認証のオプションを取り、応答を組み立ててログインの確認を呼ぶ */
    async function authenticate(
      cookie: string,
      authenticator: SoftAuthenticator,
      opts: { uv?: boolean; clientOrigin?: string; ip?: string } = {}
    ) {
      const optionsRes = await call("GET", "/passkey/generate-authenticate-options", { cookie, ip: opts.ip })
      expect(optionsRes.status).toBe(200)
      const options = await optionsRes.json()
      const withChallenge = mergeCookies(cookie, optionsRes)
      const response = authenticator.authenticate({
        challenge: options.challenge,
        origin: opts.clientOrigin ?? ORIGIN,
        rpID: RP_ID,
        uv: opts.uv,
      })
      const res = await call("POST", "/passkey/verify-authentication", {
        cookie: withChallenge,
        ip: opts.ip,
        body: { response },
      })
      return { res, options, cookie: mergeCookies(withChallenge, res) }
    }

    const passkeysOf = (userId: string) =>
      db.select().from(schema.passkeys).where(drizzle.eq(schema.passkeys.userId, userId))
    const sessionsOf = (userId: string) =>
      db.select().from(schema.authSessions).where(drizzle.eq(schema.authSessions.userId, userId))

    /** そのユーザーのセッションを 11 分前に作ったことにする */
    const makeSessionsStale = (userId: string) =>
      db
        .update(schema.authSessions)
        .set({ createdAt: new Date(Date.now() - 11 * MIN) })
        .where(drizzle.eq(schema.authSessions.userId, userId))

    const advance = (ms: number) => {
      clock += ms
    }

    return {
      call,
      login,
      registerOptions,
      register,
      authenticate,
      passkeysOf,
      sessionsOf,
      makeSessionsStale,
      advance,
      notices,
      repo,
      ip: defaultIp,
    }
  }

  /** パスキーの行を直接入れる（件数の上限・名前のない行の確認用） */
  async function insertPasskey(userId: string, name: string | null = "x") {
    const id = crypto.randomUUID()
    await db.insert(schema.passkeys).values({
      id,
      name,
      publicKey: "AA",
      userId,
      credentialID: crypto.randomUUID(),
      counter: 0,
      deviceType: "singleDevice",
      backedUp: false,
    })
    return id
  }

  describe("登録（3.2・3.3）", () => {
    it("10 分以内にログインしたセッションならパスキーを登録できる", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      const { res } = await t.register(cookie, undefined, { name: "iPhone" })
      expect(res.status).toBe(200)
      const rows = await t.passkeysOf(userId)
      expect(rows).toHaveLength(1)
      expect(rows[0].name).toBe("iPhone")
    })

    it("登録のオプションは利用者の確認と端末への保存を求める", async () => {
      const t = setup()
      const { cookie } = await t.login()
      const { res, json } = await t.registerOptions(cookie)
      expect(res.status).toBe(200)
      expect(json.authenticatorSelection).toMatchObject({ userVerification: "required", residentKey: "required" })
      expect(json.rp.id).toBe(RP_ID)
    })

    it("登録のオプションのユーザー名はメールアドレスになる", async () => {
      const t = setup()
      const { cookie, email } = await t.login()
      const { res, json } = await t.registerOptions(cookie, "?name=iPhone")
      expect(res.status).toBe(200)
      expect(json.user.name).toBe(email)
      expect(json.user.name).not.toBe("iPhone")
    })

    it("ログインから 10 分を過ぎたセッションではパスキーを登録できない", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      await t.makeSessionsStale(userId)
      const options = await t.registerOptions(cookie)
      expect(options.res.status).toBe(403)
      expect(options.json.code).toBe("SESSION_NOT_FRESH")
      const verify = await t.call("POST", "/passkey/verify-registration", { cookie, body: { response: {} } })
      expect(verify.status).toBe(403)
      expect((await verify.json()).code).toBe("SESSION_NOT_FRESH")
      expect(await t.passkeysOf(userId)).toHaveLength(0)
    })

    it("登録に失敗したら通知は送らない（10 分を過ぎたセッション）", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      // オプションまでは取れる状態で、確認の前に古くなる
      const options = await t.registerOptions(cookie)
      expect(options.res.status).toBe(200)
      await t.makeSessionsStale(userId)
      const response = createSoftAuthenticator().register({ challenge: options.json.challenge, origin: ORIGIN, rpID: RP_ID })
      const verify = await t.call("POST", "/passkey/verify-registration", { cookie: options.cookie, body: { response } })
      expect(verify.status).toBe(403)
      expect(t.notices).toHaveLength(0)
      expect(await t.passkeysOf(userId)).toHaveLength(0)
    })

    it("ログインしていないとパスキーを登録できない", async () => {
      const t = setup()
      const options = await t.registerOptions(undefined)
      expect(options.res.status).toBe(401)
      const verify = await t.call("POST", "/passkey/verify-registration", { body: { response: {} } })
      expect(verify.status).toBe(401)
    })

    it("利用者の確認のない応答ではパスキーを登録できない", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      const { res } = await t.register(cookie, undefined, { uv: false })
      expect(res.status).toBe(400)
      expect(await t.passkeysOf(userId)).toHaveLength(0)
      expect(t.notices).toHaveLength(0)
    })

    it("Preview のホストのオリジンからの登録の応答ではパスキーを使えない", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      const { res } = await t.register(cookie, undefined, { clientOrigin: PREVIEW_ORIGIN })
      expect(res.status).toBe(400)
      expect(await t.passkeysOf(userId)).toHaveLength(0)
    })

    it("登録の API でセッションは作られない（createSession: true を付けても）", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      const before = await t.sessionsOf(userId)
      const { res } = await t.register(cookie, undefined, { createSession: true })
      expect(res.status).toBe(200)
      expect(setsSessionCookie(res)).toBe(false)
      expect(await t.sessionsOf(userId)).toHaveLength(before.length)
      expect(await t.passkeysOf(userId)).toHaveLength(1)
    })

    it("名前のないパスキーは「パスキー」という名前になる", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      expect((await t.register(cookie)).res.status).toBe(200)
      const list = await t.call("GET", "/passkey/list-user-passkeys", { cookie })
      expect((await list.json()).map((p: { name: string }) => p.name)).toEqual(["パスキー"])
      expect((await t.passkeysOf(userId))[0].name).toBe("パスキー")
    })

    it.each([
      ["改行", "i\nPhone"],
      ["向きを変える文字", "i‮Phone"],
      ["33 文字", "あ".repeat(33)],
    ])("使えない文字や長すぎる名前のパスキーは登録できない（%s）", async (_label, name) => {
      const t = setup()
      const { cookie, userId } = await t.login()
      const { res } = await t.register(cookie, undefined, { name })
      expect(res.status).toBe(400)
      expect((await res.json()).code).toBe("INVALID_PASSKEY_NAME")
      expect(await t.passkeysOf(userId)).toHaveLength(0)
    })

    it("ログインし直したセッションではパスキーを登録できる", async () => {
      const t = setup()
      const old = await t.login()
      await t.makeSessionsStale(old.userId)
      expect((await t.registerOptions(old.cookie)).res.status).toBe(403)
      t.advance(61 * 1000)
      const fresh = await t.login(old.email)
      expect(fresh.userId).toBe(old.userId)
      expect((await t.register(fresh.cookie)).res.status).toBe(200)
      expect(await t.passkeysOf(old.userId)).toHaveLength(1)
    })
  })

  describe("一覧と削除（3.3）", () => {
    it("ほかのユーザーのパスキーは一覧に出ない", async () => {
      const t = setup()
      const a = await t.login()
      const b = await t.login()
      expect((await t.register(a.cookie, undefined, { name: "A" })).res.status).toBe(200)
      expect((await t.register(b.cookie, undefined, { name: "B" })).res.status).toBe(200)
      const list = await t.call("GET", "/passkey/list-user-passkeys", { cookie: a.cookie })
      expect((await list.json()).map((p: { name: string }) => p.name)).toEqual(["A"])
    })

    it("パスキーの名前は暗号文で保存され、設定画面の一覧には平文で出る（#297）", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      expect((await t.register(cookie, undefined, { name: "仕事のiPhone" })).res.status).toBe(200)
      const raw = await client<{ name: string }[]>`SELECT name FROM passkeys WHERE user_id = ${userId}`
      expect(raw).toHaveLength(1)
      expect(raw[0].name).toMatch(/^s1\.1\./)
      expect(raw[0].name).not.toContain("仕事")
      const list = await t.call("GET", "/passkey/list-user-passkeys", { cookie })
      expect((await list.json()).map((p: { name: string }) => p.name)).toEqual(["仕事のiPhone"])
    })

    it("10 分以内にログインしたセッションならパスキーを削除でき、本人に通知が届く", async () => {
      const t = setup()
      const { cookie, userId, email } = await t.login()
      expect((await t.register(cookie, undefined, { name: "iPhone" })).res.status).toBe(200)
      const [row] = await t.passkeysOf(userId)
      const res = await t.call("POST", "/passkey/delete-passkey", { cookie, body: { id: row.id } })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ status: true })
      expect(await t.passkeysOf(userId)).toHaveLength(0)
      expect(t.notices.filter((n) => n.kind === "passkey-removed")).toEqual([
        { to: email, kind: "passkey-removed", passkeyName: "iPhone" },
      ])
    })

    it("ログインから 10 分を過ぎたセッションではパスキーを削除できない", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      const id = await insertPasskey(userId)
      await t.makeSessionsStale(userId)
      const res = await t.call("POST", "/passkey/delete-passkey", { cookie, body: { id } })
      expect(res.status).toBe(403)
      expect((await res.json()).code).toBe("SESSION_NOT_FRESH")
      expect(await t.passkeysOf(userId)).toHaveLength(1)
      expect(t.notices).toHaveLength(0)
    })

    it("ほかのユーザーのパスキーは削除できない", async () => {
      const t = setup()
      const a = await t.login()
      const b = await t.login()
      const bPasskey = await insertPasskey(b.userId, "B")
      const res = await t.call("POST", "/passkey/delete-passkey", { cookie: a.cookie, body: { id: bPasskey } })
      expect(res.status).toBe(404)
      expect(await t.passkeysOf(b.userId)).toHaveLength(1)
      expect(t.notices).toHaveLength(0)
    })

    it("名前のないパスキーを削除しても通知が届く", async () => {
      const t = setup()
      const { cookie, userId, email } = await t.login()
      const id = await insertPasskey(userId, null)
      expect((await t.call("POST", "/passkey/delete-passkey", { cookie, body: { id } })).status).toBe(200)
      expect(t.notices).toEqual([{ to: email, kind: "passkey-removed", passkeyName: undefined }])
    })

    it("同じパスキーの削除を同時に送っても通知は 1 通", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      const id = await insertPasskey(userId, "iPhone")
      const results = await Promise.all([
        t.call("POST", "/passkey/delete-passkey", { cookie, body: { id } }),
        t.call("POST", "/passkey/delete-passkey", { cookie, body: { id } }),
      ])
      expect(results.map((r) => r.status).sort()).toEqual([200, 404])
      expect(await t.passkeysOf(userId)).toHaveLength(0)
      expect(t.notices.filter((n) => n.kind === "passkey-removed")).toHaveLength(1)
    })
  })

  describe("暗号化の鍵の包みと最後に使った日時（#299）", () => {
    const wrapsOf = (userId: string) =>
      db.select().from(schema.e2eeKeyWraps).where(drizzle.eq(schema.e2eeKeyWraps.userId, userId))
    const insertWrap = (userId: string, kind: string, ref: string) =>
      db
        .insert(schema.e2eeKeyWraps)
        .values({ id: crypto.randomUUID(), userId, kind, ref, target: "account", targetVersion: 1, wrapped: "w1.x" })
    const credentialOf = async (passkeyId: string) =>
      (await db.select().from(schema.passkeys).where(drizzle.eq(schema.passkeys.id, passkeyId)))[0].credentialID

    it("パスキーを削除すると暗号化の鍵の包みも論理削除される（ほかのパスキー・復旧キー・ほかの人の包みは残る）", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      const other = await t.login()
      const [id, keptId] = [await insertPasskey(userId, "iPhone"), await insertPasskey(userId, "Mac")]
      const [ref, keptRef] = [await credentialOf(id), await credentialOf(keptId)]
      await insertWrap(userId, "passkey", ref)
      await insertWrap(userId, "passkey", keptRef)
      await insertWrap(userId, "recovery", "recovery")
      await insertWrap(other.userId, "passkey", ref)

      expect((await t.call("POST", "/passkey/delete-passkey", { cookie, body: { id } })).status).toBe(200)

      const wraps = await wrapsOf(userId)
      expect(wraps).toHaveLength(3)
      expect(wraps.filter((w) => w.deletedAt).map((w) => w.ref)).toEqual([ref])
      expect((await wrapsOf(other.userId))[0].deletedAt).toBeNull()
    })

    it("パスキーの削除が断られたら、包みは残る", async () => {
      const t = setup()
      const a = await t.login()
      const b = await t.login()
      const id = await insertPasskey(b.userId, "B")
      await insertWrap(b.userId, "passkey", await credentialOf(id))
      await insertWrap(a.userId, "passkey", await credentialOf(id))
      expect((await t.call("POST", "/passkey/delete-passkey", { cookie: a.cookie, body: { id } })).status).toBe(404)
      expect((await wrapsOf(b.userId))[0].deletedAt).toBeNull()
      expect((await wrapsOf(a.userId))[0].deletedAt).toBeNull()
    })

    it("ログインすると最後に使った日時が進む（コードでもパスキーでも。updated_at は変えない）", async () => {
      const t = setup()
      const { cookie, userId, email } = await t.login()
      const userOf = async () => (await db.select().from(schema.users).where(drizzle.eq(schema.users.id, userId)))[0]
      const { authenticator } = await t.register(cookie, undefined, { name: "iPhone" })
      const old = new Date(Date.now() - 10 * 24 * 60 * MIN)
      const makeOld = () =>
        db.update(schema.users).set({ lastSeenAt: old, updatedAt: old }).where(drizzle.eq(schema.users.id, userId))

      await makeOld()
      t.advance(2 * MIN) // コードの送り直しの間隔をあける
      await t.login(email)
      expect(Math.abs(Date.now() - (await userOf()).lastSeenAt.getTime())).toBeLessThan(3 * MIN)
      expect((await userOf()).updatedAt).toEqual(old)

      await makeOld()
      expect((await t.authenticate("", authenticator)).res.status).toBe(200)
      expect(Math.abs(Date.now() - (await userOf()).lastSeenAt.getTime())).toBeLessThan(3 * MIN)
    })
  })

  describe("暗号化の鍵の包みの競合と失敗（攻撃。#299）", () => {
    const WRAP = `w1.${Buffer.alloc(60, 7).toString("base64url")}`

    async function prepare() {
      const t = setup()
      const user = await t.login()
      const passkeyId = await insertPasskey(user.userId, "iPhone")
      const [{ credentialID: credentialId }] = await db
        .select()
        .from(schema.passkeys)
        .where(drizzle.eq(schema.passkeys.id, passkeyId))
      const e2ee = await import("@/modules/e2ee/domain/crypto")
      const { KeySetService } = await import("@/modules/e2ee/application/services/KeySetService")
      const { DrizzleKeySetRepository } = await import("@/modules/e2ee/infrastructure/DrizzleKeySetRepository")
      const service = new KeySetService({ repository: new DrizzleKeySetRepository(db), canStartEncryption: () => true })
      const authKey = await e2ee.deriveAuthKey(e2ee.generateAccountKey(), user.userId)
      const input = {
        generation: 1,
        authKeyHash: await e2ee.hashAuthKey(authKey),
        recoveryWrap: WRAP,
        accountWrap: WRAP,
        passkeyWraps: [{ credentialId, wrapped: WRAP }],
      }
      const remove = () => t.call("POST", "/passkey/delete-passkey", { cookie: user.cookie, body: { id: passkeyId } })
      const add = () => service.addPasskeyWrap(user.userId, { authKey, credentialId, wrapped: WRAP }, async () => {})
      const activePasskeyWraps = async () =>
        (await db.select().from(schema.e2eeKeyWraps).where(drizzle.eq(schema.e2eeKeyWraps.userId, user.userId))).filter(
          (w) => w.kind === "passkey" && w.deletedAt === null
        )
      const passkeysLeft = async () =>
        (await db.select().from(schema.passkeys).where(drizzle.eq(schema.passkeys.id, passkeyId))).length
      return { t, user, service, input, remove, add, activePasskeyWraps, passkeysLeft }
    }

    /** lock の行を別の接続で押さえ、first・second をこの順で待たせてから放す */
    async function inOrder(
      lock: ReturnType<typeof import("drizzle-orm").sql>,
      first: () => Promise<unknown>,
      second: () => Promise<unknown>
    ) {
      let results!: Promise<PromiseSettledResult<unknown>[]>
      await db.transaction(async (tx) => {
        await tx.execute(lock)
        const a = first()
        await waitUntilBlocked(a)
        const b = second()
        await waitUntilBlocked([a, b])
        results = Promise.allSettled([a, b])
      })
      return results
    }

    it.each(["削除が先", "追加が先"])("包みの追加とパスキーの削除が並んでも、消えたパスキーの包みは残らない（%s）", async (order) => {
      const c = await prepare()
      await c.service.setup(c.user.userId, { ...c.input, passkeyWraps: [] })
      const lock = drizzle.sql`select 1 from e2ee_key_sets where user_id = ${c.user.userId} for update`
      const deleteFirst = order === "削除が先"
      const results = await inOrder(lock, deleteFirst ? c.remove : c.add, deleteFirst ? c.add : c.remove)
      const [removed, added] = deleteFirst ? results : [results[1], results[0]]
      expect(removed).toMatchObject({ status: "fulfilled", value: { status: 200 } })
      if (deleteFirst) expect(added).toMatchObject({ status: "rejected", reason: { code: "E2EE_PASSKEY_NOT_FOUND" } })
      else expect(added.status).toBe("fulfilled")
      expect(await c.passkeysLeft()).toBe(0)
      expect(await c.activePasskeyWraps()).toEqual([])
    })

    it.each(["削除が先", "準備が先"])(
      "鍵の組のない利用者の準備とパスキーの削除が並んでも、デッドロックせず、包みは残らない（%s）",
      async (order) => {
        const c = await prepare()
        const lock = drizzle.sql`select 1 from passkeys where user_id = ${c.user.userId} for update`
        const run = () => c.service.setup(c.user.userId, c.input)
        const deleteFirst = order === "削除が先"
        const results = await inOrder(lock, deleteFirst ? c.remove : run, deleteFirst ? run : c.remove)
        const [removed, prepared] = deleteFirst ? results : [results[1], results[0]]
        expect(removed).toMatchObject({ status: "fulfilled", value: { status: 200 } })
        if (deleteFirst) expect(prepared).toMatchObject({ status: "rejected", reason: { code: "E2EE_PASSKEY_NOT_FOUND" } })
        else expect(prepared.status).toBe("fulfilled")
        expect(await c.passkeysLeft()).toBe(0)
        expect(await c.activePasskeyWraps()).toEqual([])
      }
    )

    it("準備がパスキーを確かめた後に削除が来ても、削除は準備の終わりを待ち、包みは残らない", async () => {
      const c = await prepare()
      // この利用者のパスキーの包みを入れる直前で、gate のロックを待たせて、その間に削除を送る
      const name = `attack_slow_${c.user.userId.replace(/[^A-Za-z0-9]/g, "")}`
      const gate = `pg_advisory_xact_lock(hashtextextended('${name}', 0))`
      await client.unsafe(
        `create function ${name}() returns trigger language plpgsql as $$ begin perform ${gate}; return new; end $$`
      )
      await client.unsafe(
        `create trigger ${name} before insert on e2ee_key_wraps for each row when (new.user_id = '${c.user.userId}' and new.kind = 'passkey') execute function ${name}()`
      )
      try {
        let both!: Promise<[unknown, Response]>
        await db.transaction(async (tx) => {
          await tx.execute(drizzle.sql.raw(`select ${gate}`))
          const prepared = c.service.setup(c.user.userId, c.input)
          await waitUntilBlocked(prepared)
          const removing = c.remove()
          await waitUntilBlocked([prepared, removing])
          both = Promise.all([prepared, removing])
        })
        expect((await both)[1].status).toBe(200)
      } finally {
        await client.unsafe(`drop function ${name}() cascade`)
      }
      expect(await c.passkeysLeft()).toBe(0)
      expect(await c.activePasskeyWraps()).toEqual([])
    })

    /** この利用者の行の更新だけを失敗させるトリガー（ほかのテストのファイルに影響しない） */
    async function failing(table: "users" | "e2ee_key_wraps", column: "id" | "user_id", userId: string, work: () => Promise<void>) {
      const name = `attack_${userId.replace(/[^A-Za-z0-9]/g, "")}`
      await client.unsafe(`create function ${name}() returns trigger language plpgsql as $$ begin raise exception 'attack'; end $$`)
      await client.unsafe(
        `create trigger ${name} before update on ${table} for each row when (old.${column} = '${userId}') execute function ${name}()`
      )
      try {
        await work()
      } finally {
        await client.unsafe(`drop function ${name}() cascade`)
      }
    }

    it("包みの論理削除に失敗したら、パスキーも消さない（1 つのトランザクション）", async () => {
      const c = await prepare()
      await c.service.setup(c.user.userId, c.input)
      const log = vi.spyOn(console, "error").mockImplementation(() => {})
      await failing("e2ee_key_wraps", "user_id", c.user.userId, async () => {
        expect((await c.remove()).status).toBeGreaterThanOrEqual(500)
      })
      log.mockRestore()
      expect(await c.passkeysLeft()).toBe(1)
      expect(await c.activePasskeyWraps()).toHaveLength(1)
    })

    it("最後に使った日時の記録に失敗しても、ログインできる", async () => {
      const t = setup()
      const { userId, email } = await t.login()
      const old = new Date(Date.now() - 10 * 24 * 60 * MIN)
      await db.update(schema.users).set({ lastSeenAt: old }).where(drizzle.eq(schema.users.id, userId))
      const log = vi.spyOn(console, "error").mockImplementation(() => {})
      await failing("users", "id", userId, async () => {
        t.advance(2 * MIN)
        await t.login(email) // 中で 200 を確かめる
      })
      expect(log.mock.calls.flat().join("\n")).toContain("最後に使った日時の記録に失敗しました")
      log.mockRestore()
    })
  })

  describe("通知（3.4）", () => {
    it("パスキーを登録すると本人に通知が届く", async () => {
      const t = setup()
      const { cookie, email } = await t.login()
      expect((await t.register(cookie, undefined, { name: "iPhone" })).res.status).toBe(200)
      expect(t.notices).toEqual([{ to: email, kind: "passkey-added", passkeyName: "iPhone" }])
    })

    it("通知の送信に失敗してもパスキーは登録される", async () => {
      const t = setup({ failNotice: true })
      const { cookie, userId } = await t.login()
      const { res } = await t.register(cookie, undefined, { name: "iPhone" })
      expect(res.status).toBe(200)
      expect(await t.passkeysOf(userId)).toHaveLength(1)
    })

    it.each([
      ["送信数の記録（passkey_notified）", "recordPasskeyNotified"],
      ["送信数の確認", "checkAlert"],
    ] as const)("%s が DB のエラーで失敗しても、本人への通知は送る（#250）", async (_label, method) => {
      const t = setup()
      const { cookie, email } = await t.login()
      const spy = vi.spyOn(t.repo, method).mockRejectedValue(new Error("db down"))
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {})
      try {
        expect((await t.register(cookie, undefined, { name: "iPhone" })).res.status).toBe(200)
        expect(t.notices).toEqual([{ to: email, kind: "passkey-added", passkeyName: "iPhone" }])
        expect(spy).toHaveBeenCalled()
      } finally {
        spy.mockRestore()
        errorLog.mockRestore()
      }
    })

    it("パスキーの通知を送ると送信数の監視の記録（passkey_notified）が残る", async () => {
      const t = setup()
      const { cookie, email } = await t.login()
      expect((await t.register(cookie)).res.status).toBe(200)
      const rows = await db
        .select()
        .from(schema.otpEvents)
        .where(
          drizzle.and(
            drizzle.eq(schema.otpEvents.emailHash, t.repo.hashEmail(email)),
            drizzle.eq(schema.otpEvents.kind, "passkey_notified")
          )
        )
      expect(rows).toHaveLength(1)
    })
    it("パスキーの通知は送信数の監視に数える（コード 65 通 + 通知 6 通で 1 回知らせる）", async () => {
      const t = setup()
      // 並列のほかのテストの送信を数えないよう、5 日先の時刻で数える（ほかのテストの 2 日先の知らせとも重ならない）
      const at = Date.now() + 5 * 24 * 60 * MIN
      await db.insert(schema.otpEvents).values(
        Array.from({ length: 65 }, (_, i) => ({
          id: crypto.randomUUID(),
          emailHash: t.repo.hashEmail(newEmail()),
          ip: "unknown",
          // 並列のほかのテストの、IP ごとの送信の数に入らない値
          ipHash: "filler",
          kind: "sent",
          createdAt: new Date(at - (65 - i) * MIN),
        }))
      )
      const email = newEmail()
      for (let i = 0; i < 5; i++) await t.repo.recordPasskeyNotified(email, new Date(at - MIN))
      expect((await t.repo.checkAlert(new Date(at))).alert).toBe(false)
      await t.repo.recordPasskeyNotified(email, new Date(at - MIN))
      expect(await t.repo.checkAlert(new Date(at))).toEqual({ alert: true, sentLast24h: 71 })
      expect((await t.repo.checkAlert(new Date(at + 1000))).alert).toBe(false)
    })
  })

  describe("お知らせ（#376）", () => {
    const noticesOf = async (userId: string) => {
      const { createNotices } = await import("@/test/noticesDb")
      return createNotices(db as never).kindsOf(userId)
    }
    const remove = (t: ReturnType<typeof setup>, cookie: string, id: string) =>
      t.call("POST", "/passkey/delete-passkey", { cookie, body: { id } })

    // Scenario: パスキーの追加と削除がお知らせとメールの両方で届く
    it("追加と削除のお知らせが 1 件ずつでき、同じメールも 1 通ずつ届く", async () => {
      const t = setup()
      const { cookie, userId, email } = await t.login()
      await t.register(cookie, undefined, { name: "iPhone" })
      expect(await noticesOf(userId)).toEqual(["passkey_added"])
      expect((await remove(t, cookie, (await t.passkeysOf(userId))[0].id)).status).toBe(200)
      expect(await noticesOf(userId)).toEqual(["passkey_added", "passkey_removed"])
      expect(t.notices).toEqual([
        { to: email, kind: "passkey-added", passkeyName: "iPhone" },
        { to: email, kind: "passkey-removed", passkeyName: "iPhone" },
      ])
    })

    it("メールの送信に失敗しても、お知らせは残る", async () => {
      const t = setup({ failNotice: true })
      const { cookie, userId } = await t.login()
      await t.register(cookie)
      expect(await noticesOf(userId)).toEqual(["passkey_added"])
    })

    it("消せなかった削除（ほかの人のもの・ないもの）では、どちらの人にもできない", async () => {
      const t = setup()
      const [a, b] = [await t.login(), await t.login()]
      const id = await insertPasskey(b.userId, "B")
      expect((await remove(t, a.cookie, id)).status).toBe(404)
      expect((await remove(t, a.cookie, crypto.randomUUID())).status).toBe(404)
      expect(await noticesOf(a.userId)).toEqual([])
      expect(await noticesOf(b.userId)).toEqual([])
    })

    // Scenario: パスキーの登録が上限で取り消されたら残らない
    it("同時の登録で上限を超えて取り消された登録では、お知らせはできない", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      for (let i = 0; i < 9; i++) await insertPasskey(userId)
      const options = await t.registerOptions(cookie)
      const response = createSoftAuthenticator().register({ challenge: options.json.challenge, origin: ORIGIN, rpID: RP_ID })
      // before の件数の確認（9 件）を通った後に、別の登録が入った状態を作る
      const guard = t.repo.guardPasskeyRegistration.bind(t.repo)
      vi.spyOn(t.repo, "guardPasskeyRegistration").mockImplementation(async (...args) => {
        await insertPasskey(userId)
        return guard(...args)
      })
      const res = await t.call("POST", "/passkey/verify-registration", { cookie: options.cookie, body: { response } })
      expect((await res.json()).code).toBe("PASSKEY_LIMIT")
      expect(await t.passkeysOf(userId)).toHaveLength(10)
      expect(await noticesOf(userId)).toEqual([])
    })

    it("パスキーの削除と退会の実行が重なっても、デッドロックせず、退会は成功する", async () => {
      const { createAccountDeletions } = await import("@/test/accountDeletionDb")
      const deletions = createAccountDeletions(db as never)
      const t = setup()
      for (let i = 0; i < 10; i++) {
        const { cookie, userId } = await t.login(undefined, newIp())
        // 鍵の組のある人とない人（ない人は、鍵の組のロックで順に並ばない）
        if (i % 2) await db.insert(schema.e2eeKeySets).values({ userId, authKeyHash: "h" })
        const id = await insertPasskey(userId)
        await deletions.request(userId)
        const [removed, executed] = await Promise.all([remove(t, cookie, id), deletions.execute(userId)])
        expect(executed.status).toBe("executed")
        expect(removed.status).toBeLessThan(500)
        expect(await noticesOf(userId)).toEqual([])
      }
    })
  })

  describe("件数と登録の回数の上限（3.4a）", () => {
    it("パスキーが 10 件あると 11 件目は登録できない", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      for (let i = 0; i < 10; i++) await insertPasskey(userId)
      const options = await t.registerOptions(cookie)
      expect(options.res.status).toBe(400)
      expect(options.json.code).toBe("PASSKEY_LIMIT")
      const verify = await t.call("POST", "/passkey/verify-registration", { cookie, body: { response: {} } })
      expect(verify.status).toBe(400)
      expect((await verify.json()).code).toBe("PASSKEY_LIMIT")
      expect(await t.passkeysOf(userId)).toHaveLength(10)
      expect(t.notices).toHaveLength(0)
    })

    it("24 時間に 6 回目の登録は断る", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      for (let i = 0; i < 5; i++) expect((await t.register(cookie)).res.status).toBe(200)
      const sixth = await t.call("POST", "/passkey/verify-registration", { cookie, body: { response: {} } })
      expect(sixth.status).toBe(429)
      expect((await sixth.json()).code).toBe("PASSKEY_CHANGE_LIMIT")
      expect(await t.passkeysOf(userId)).toHaveLength(5)
      expect(t.notices.filter((n) => n.kind === "passkey-added")).toHaveLength(5)
      // オプションの取得も、数えずに断る
      expect((await t.registerOptions(cookie)).res.status).toBe(429)
    })

    it("同じ IP から 24 時間に 11 回目の登録は断る", async () => {
      const t = setup()
      // 同じ IP の 2 人で 10 回（1 分の rateLimit に当たらないよう、記録を直接入れる）
      const others = [newEmail(), newEmail()]
      await db.insert(schema.otpEvents).values(
        Array.from({ length: 10 }, (_, i) => ({
          id: crypto.randomUUID(),
          emailHash: t.repo.hashEmail(others[i % 2]),
          ip: t.ip,
          ipHash: t.repo.hashIp(t.ip),
          kind: "passkey_registered",
          createdAt: new Date(Date.now() - (i + 1) * MIN),
        }))
      )
      // 3 人目の 1 回目（同じ IP の 11 回目）
      const { cookie } = await t.login()
      const res = await t.call("POST", "/passkey/verify-registration", { cookie, body: { response: {} } })
      expect(res.status).toBe(429)
      expect((await res.json()).code).toBe("PASSKEY_CHANGE_LIMIT")
    })

    it("古いセッションでの呼び出しは回数に数えない", async () => {
      const t = setup()
      const old = await t.login()
      await t.makeSessionsStale(old.userId)
      for (let i = 0; i < 5; i++) {
        const res = await t.call("POST", "/passkey/verify-registration", { cookie: old.cookie, body: { response: {} } })
        expect(res.status).toBe(403)
      }
      t.advance(61 * 1000)
      const fresh = await t.login(old.email)
      expect((await t.register(fresh.cookie)).res.status).toBe(200)
    })

    it("登録の上限に達したユーザーでも本人のパスキーを削除できる", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      for (let i = 0; i < 5; i++) expect((await t.register(cookie)).res.status).toBe(200)
      const [row] = await t.passkeysOf(userId)
      expect((await t.call("POST", "/passkey/delete-passkey", { cookie, body: { id: row.id } })).status).toBe(200)
      expect(t.notices.filter((n) => n.kind === "passkey-removed")).toHaveLength(1)
    })

    it("同時に登録しても回数の上限を超えない", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      for (let i = 0; i < 4; i++) expect((await t.register(cookie)).res.status).toBe(200)
      // 3 つのチャレンジを先に取り、確認を同時に送る
      const prepared = []
      for (let i = 0; i < 3; i++) {
        const options = await t.registerOptions(cookie)
        expect(options.res.status).toBe(200)
        const response = createSoftAuthenticator().register({ challenge: options.json.challenge, origin: ORIGIN, rpID: RP_ID })
        prepared.push({ cookie: options.cookie, response })
      }
      const results = await Promise.all(
        prepared.map((p) => t.call("POST", "/passkey/verify-registration", { cookie: p.cookie, body: { response: p.response } }))
      )
      expect(results.map((r) => r.status).sort()).toEqual([200, 429, 429])
      expect(await t.passkeysOf(userId)).toHaveLength(5)
      expect(t.notices.filter((n) => n.kind === "passkey-added")).toHaveLength(5)
    })

    it("同時に登録しても 10 件を超えない（#250）", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      for (let i = 0; i < 9; i++) await insertPasskey(userId)
      // 3 つのチャレンジを先に取り（9 件なのでどれも通る）、確認を同時に送る
      const prepared = []
      for (let i = 0; i < 3; i++) {
        const options = await t.registerOptions(cookie)
        expect(options.res.status).toBe(200)
        const response = createSoftAuthenticator().register({ challenge: options.json.challenge, origin: ORIGIN, rpID: RP_ID })
        prepared.push({ cookie: options.cookie, response })
      }
      const results = await Promise.all(
        prepared.map((p) => t.call("POST", "/passkey/verify-registration", { cookie: p.cookie, body: { response: p.response } }))
      )
      expect(results.map((r) => r.status).sort()).toEqual([200, 400, 400])
      for (const r of results.filter((r) => r.status === 400)) expect((await r.json()).code).toBe("PASSKEY_LIMIT")
      expect(await t.passkeysOf(userId)).toHaveLength(10)
      expect(t.notices.filter((n) => n.kind === "passkey-added")).toHaveLength(1)
    })
  })

  describe("ログインとロックの解除（3.4）", () => {
    it("パスキーでログインできる（新しいセッション）", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      const { authenticator } = await t.register(cookie)
      const res = (await t.authenticate("", authenticator)).res
      expect(res.status).toBe(200)
      expect(setsSessionCookie(res)).toBe(true)
      expect((await res.json()).user.id).toBe(userId)
    })

    it("利用者の確認のない応答ではログインできない", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      const { authenticator } = await t.register(cookie)
      const before = (await t.sessionsOf(userId)).length
      const { res } = await t.authenticate("", authenticator, { uv: false })
      expect(res.status).toBeGreaterThanOrEqual(400)
      expect(setsSessionCookie(res)).toBe(false)
      expect(await t.sessionsOf(userId)).toHaveLength(before)
    })

    it("Preview のホストのオリジンからの認証の応答ではログインできない", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      const { authenticator } = await t.register(cookie)
      const before = (await t.sessionsOf(userId)).length
      const { res } = await t.authenticate("", authenticator, { clientOrigin: PREVIEW_ORIGIN })
      expect(res.status).toBe(400)
      expect(setsSessionCookie(res)).toBe(false)
      expect(await t.sessionsOf(userId)).toHaveLength(before)
    })

    it("パスキーでログインするとコードのロックが解ける", async () => {
      const t = setup()
      const { cookie, email } = await t.login()
      const { authenticator } = await t.register(cookie)
      // ログインの後に、ある IP がロックされた（時計はサーバーの now に合わせて 61 秒進める）
      t.advance(61 * 1000)
      const attacked = newIp()
      await db.insert(schema.otpEvents).values({
        id: crypto.randomUUID(),
        emailHash: t.repo.hashEmail(email),
        ip: attacked,
        ipHash: t.repo.hashIp(attacked),
        kind: "locked",
        createdAt: new Date(Date.now() + 30 * 1000),
      })
      expect(await t.repo.guardVerify(email, attacked, new Date(Date.now() + 61 * 1000))).toMatchObject({
        kind: "reject",
        reason: "locked",
      })

      // 本人が別の IP からパスキーでログインする
      expect((await t.authenticate("", authenticator, { ip: newIp() })).res.status).toBe(200)

      // ロックされていた IP からも、新しく送ったコードでログインできる
      t.advance(61 * 1000)
      await t.login(email, attacked)
    })

    it("同じ IP から 1 分に 11 回目のパスキーのログインは断る", async () => {
      const t = setup()
      const ip = newIp()
      const statuses: number[] = []
      for (let i = 0; i < 11; i++) {
        const res = await t.call("POST", "/passkey/verify-authentication", { ip, body: { response: { id: "x" } } })
        statuses.push(res.status)
      }
      expect(statuses.slice(0, 10)).not.toContain(429)
      expect(statuses[10]).toBe(429)
    })
  })

  describe("10 分を過ぎたセッションでのパスキーでの確かめ直し（3.5）", () => {
    it("本人のパスキーで確かめると 10 分以内のセッションになる", async () => {
      const t = setup()
      const { cookie, userId } = await t.login()
      const { authenticator } = await t.register(cookie, undefined, { name: "iPhone" })
      await t.makeSessionsStale(userId)
      expect((await t.registerOptions(cookie)).res.status).toBe(403)

      const { res, options, cookie: renewed } = await t.authenticate(cookie, authenticator)
      // オプションには本人のパスキーだけが入る
      expect(options.allowCredentials.map((c: { id: string }) => c.id)).toEqual([authenticator.credentialId])
      expect(res.status).toBe(200)
      expect(setsSessionCookie(res)).toBe(true)
      expect((await res.json()).user.id).toBe(userId)

      // 新しいセッションでは登録も削除もできる
      expect((await t.register(renewed)).res.status).toBe(200)
      const [first] = await t.passkeysOf(userId)
      expect((await t.call("POST", "/passkey/delete-passkey", { cookie: renewed, body: { id: first.id } })).status).toBe(200)
    })

    it("別のユーザーのパスキーで確かめてもセッションは切り替わらず追加できない", async () => {
      const t = setup()
      const a = await t.login()
      const b = await t.login()
      const { authenticator: bKey } = await t.register(b.cookie)
      await t.makeSessionsStale(a.userId)
      const aSessions = (await t.sessionsOf(a.userId)).length
      const bSessions = (await t.sessionsOf(b.userId)).length

      const { res, cookie: after } = await t.authenticate(a.cookie, bKey)
      expect(res.status).toBe(403)
      expect((await res.json()).code).toBe("PASSKEY_USER_MISMATCH")
      expect(setsSessionCookie(res)).toBe(false)
      expect(await t.sessionsOf(a.userId)).toHaveLength(aSessions)
      expect(await t.sessionsOf(b.userId)).toHaveLength(bSessions)

      // A のセッションのまま（Cookie も変わらない）で、登録はまだできない
      const session = await t.call("GET", "/get-session", { cookie: after })
      expect((await session.json()).user.id).toBe(a.userId)
      const options = await t.registerOptions(after)
      expect(options.res.status).toBe(403)
      expect(options.json.code).toBe("SESSION_NOT_FRESH")
    })
  })
})
