// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { withEmailHash } from "@/test/userRows"

/**
 * 調査用の API（#306 の段階 3。design D7）を、route を通して実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

type Schema = typeof import("@/infrastructure/db/drizzle/schema")
type Db = typeof import("@/infrastructure/db/drizzle/client").db

const TOKEN = "investigation-token-for-tests-0123456789"
const REASON = "不正ログインの問い合わせ"
const DAY = 24 * 60 * 60 * 1000
const SECRET_SESSION_TOKEN = "session-token-for-tests"

describe.skipIf(!TEST_DB_URL)("調査用の API（実 DB）", () => {
  let db: Db
  let schema: Schema
  let drizzle: typeof import("drizzle-orm")
  let POST: typeof import("@/app/api/maintenance/auth-records/route").POST
  let otp: import("@/modules/identity/infrastructure/OtpEventRepository").OtpEventRepository
  const userIds: string[] = []
  const emailHashes: string[] = []
  const departedHashes: string[] = []

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    drizzle = await import("drizzle-orm")
    POST = (await import("@/app/api/maintenance/auth-records/route")).POST
    const { OtpEventRepository } = await import("@/modules/identity/infrastructure/OtpEventRepository")
    const { resolveAuthEnv } = await import("@/infrastructure/auth/env")
    otp = new OtpEventRepository(db, resolveAuthEnv(process.env).otpEventHmacKey)
  })

  beforeEach(() => {
    vi.stubEnv("AUTH_INVESTIGATION_TOKEN", TOKEN)
    vi.stubEnv("MAINTENANCE_TOKEN", undefined)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  afterAll(async () => {
    if (!db) return
    if (userIds.length) await db.delete(schema.users).where(drizzle.inArray(schema.users.id, userIds))
    if (emailHashes.length) {
      await db.delete(schema.otpEvents).where(drizzle.inArray(schema.otpEvents.emailHash, emailHashes))
    }
    if (departedHashes.length) {
      await db.delete(schema.loginEvents).where(drizzle.inArray(schema.loginEvents.emailHash, departedHashes))
      await db.delete(schema.authRecordViews).where(drizzle.inArray(schema.authRecordViews.emailHash, departedHashes))
      await db.delete(schema.emailChanges).where(drizzle.inArray(schema.emailChanges.emailHash, departedHashes))
    }
    await db.$client.end()
  })

  async function newUser() {
    const id = crypto.randomUUID()
    const email = `${id}@example.com`
    await db.insert(schema.users).values(withEmailHash({ id, email, name: "太郎" }))
    userIds.push(id)
    emailHashes.push(otp.hashEmail(email))
    return { id, email }
  }

  function login(userId: string, at: Date, ip = "203.0.113.5", id: string = crypto.randomUUID()) {
    return { id, userId, method: "email-otp", ip, userAgent: "TestBrowser/1.0", createdAt: at }
  }

  async function call(body: Record<string, unknown>, { ip = "198.51.100.7", token = TOKEN } = {}) {
    const res = await POST(
      new Request("http://localhost/api/maintenance/auth-records", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "x-real-ip": ip },
        body: JSON.stringify({ reason: REASON, ...body }),
      })
    )
    const text = await res.text()
    return { status: res.status, text, json: text ? JSON.parse(text) : null }
  }

  const viewsOf = (userId: string) =>
    db.select().from(schema.authRecordViews).where(drizzle.eq(schema.authRecordViews.userId, userId))

  it("利用者の認証の記録を復号して返し、トークン・アドレス・ハッシュ・ほかの人の記録は入れない", async () => {
    const user = await newUser()
    const other = await newUser()
    const now = Date.now()
    await db.insert(schema.loginEvents).values([
      login(user.id, new Date(now - 2000), "203.0.113.5"),
      { ...login(user.id, new Date(now - 1000), "203.0.113.6"), method: "passkey" },
      login(other.id, new Date(now - 500), "192.0.2.99"),
    ])
    await db.insert(schema.authSessions).values([
      {
        id: crypto.randomUUID(),
        token: `${SECRET_SESSION_TOKEN}-${user.id}`,
        userId: user.id,
        expiresAt: new Date(now + DAY),
        ipAddress: "203.0.113.6",
        userAgent: "Session\u001b[31m/1.0",
      },
      {
        id: crypto.randomUUID(),
        token: `${SECRET_SESSION_TOKEN}-${other.id}`,
        userId: other.id,
        expiresAt: new Date(now + DAY),
        ipAddress: "192.0.2.99",
      },
    ])
    await otp.guardSend(user.email, "203.0.113.5", new Date(now - 3000))
    await otp.guardVerify(user.email, "203.0.113.5", new Date(now - 2000))
    await otp.guardSend(other.email, "192.0.2.99", new Date(now - 3000))

    const { status, json, text } = await call({ email: user.email })
    expect(status).toBe(200)
    expect(json.found).toBe(true)
    expect(json.logins).toEqual({
      items: [
        { at: new Date(now - 1000).toISOString(), method: "passkey", ip: "203.0.113.6", userAgent: "TestBrowser/1.0" },
        { at: new Date(now - 2000).toISOString(), method: "email-otp", ip: "203.0.113.5", userAgent: "TestBrowser/1.0" },
      ],
      nextCursor: null,
    })
    expect(json.sessions.items).toEqual([
      {
        at: expect.any(String),
        expiresAt: new Date(now + DAY).toISOString(),
        ip: "203.0.113.6",
        userAgent: "Session\u001b[31m/1.0",
      },
    ])
    expect(json.otpEvents.items).toEqual([
      { at: new Date(now - 2000).toISOString(), kind: "attempted", ip: "203.0.113.5" },
      { at: new Date(now - 3000).toISOString(), kind: "sent", ip: "203.0.113.5" },
    ])
    expect(json.views.items).toEqual([])
    for (const secret of [
      SECRET_SESSION_TOKEN,
      user.email,
      other.email,
      otp.hashEmail(user.email),
      otp.hashIp("203.0.113.5"),
      "192.0.2.99",
    ]) {
      expect(text).not.toContain(secret)
    }
  })

  it("見たことが記録に残り、2 回目には 1 回目の閲覧と全利用者の件数が入る", async () => {
    const user = await newUser()
    const other = await newUser()
    await call({ email: other.email })
    await call({ email: user.email, reason: "1 回目の理由" }, { ip: "198.51.100.1" })
    const second = await call({ email: user.email, reason: "2 回目の理由" }, { ip: "198.51.100.2" })

    const rows = await viewsOf(user.id)
    expect(rows.map((r) => [r.reason, r.ip]).sort()).toEqual([
      ["1 回目の理由", "198.51.100.1"],
      ["2 回目の理由", "198.51.100.2"],
    ])
    const [first] = rows.filter((r) => r.reason === "1 回目の理由")
    expect(second.json.views.items).toEqual([
      { at: first.createdAt.toISOString(), reason: "1 回目の理由", ip: "198.51.100.1" },
    ])
    // ほかの利用者の閲覧も数える（ほかのテストの分もあるので、下限だけを見る）
    expect(second.json.recentViews.count).toBeGreaterThanOrEqual(2)
    expect(new Date(second.json.recentViews.lastAt).getTime()).toBeGreaterThanOrEqual(first.createdAt.getTime())

    // DB の値は暗号文
    const raw = await db.execute(
      drizzle.sql`SELECT reason, ip FROM auth_record_views WHERE user_id = ${user.id}`
    )
    for (const row of raw) {
      expect(row.reason).toMatch(/^s1\./)
      expect(row.ip).toMatch(/^s1\./)
    }
  })

  it("500 件を超える記録も最初の 1 件まで見られ、続きの要求も閲覧として記録する", async () => {
    const user = await newUser()
    const base = Date.now() - DAY
    await db
      .insert(schema.loginEvents)
      .values(Array.from({ length: 501 }, (_, i) => login(user.id, new Date(base + i * 1000), `10.0.${i >> 8}.${i & 255}`)))

    const first = await call({ email: user.email })
    expect(first.json.logins.items).toHaveLength(500)
    expect(first.json.logins.items[0].ip).toBe("10.0.1.244")
    expect(first.json.logins.items[499].ip).toBe("10.0.0.1")

    const second = await call({ email: user.email, section: "logins", cursor: first.json.logins.nextCursor })
    expect(second.json.logins).toEqual({
      items: [expect.objectContaining({ ip: "10.0.0.0" })],
      nextCursor: null,
    })
    expect(second.json).not.toHaveProperty("sessions")
    expect(await viewsOf(user.id)).toHaveLength(2)
  })

  it("同じミリ秒の中でマイクロ秒だけが違う記録も、続きの境目で落とさない", async () => {
    const user = await newUser()
    const hash = otp.hashEmail(user.email)
    const { encodeEncryptedValue } = await import("@/infrastructure/db/drizzle/encryptedText")
    const ip = encodeEncryptedValue("203.0.113.5", { table: "otp_events", column: "ip" })
    await db.execute(drizzle.sql`
      INSERT INTO otp_events (id, email_hash, ip, ip_hash, kind, created_at)
      SELECT gen_random_uuid()::text, ${hash}, ${ip}, 'h', 'attempted',
        date_trunc('second', now() AT TIME ZONE 'UTC') - interval '1 hour' + n * interval '1 microsecond'
      FROM generate_series(1, 600) AS n`)
    const first = await call({ email: user.email, section: "otpEvents" })
    const second = await call({ email: user.email, section: "otpEvents", cursor: first.json.otpEvents.nextCursor })
    expect(first.json.otpEvents.items).toHaveLength(500)
    expect(second.json.otpEvents.items).toHaveLength(100)
    expect(second.json.otpEvents.nextCursor).toBeNull()
  })

  it("別の利用者の続きの値を渡しても、その人の記録は混ざらない", async () => {
    const user = await newUser()
    const other = await newUser()
    await db.insert(schema.loginEvents).values(login(other.id, new Date(Date.now() - 5000), "192.0.2.99", `o-${other.id}`))
    const cursor = `${new Date(Date.now() - 1000).toISOString().slice(0, -1)}000~o-${other.id}`
    const { json } = await call({ email: user.email, section: "logins", cursor })
    expect(json.logins).toEqual({ items: [], nextCursor: null })
  })

  it("期限を過ぎた記録は返さない", async () => {
    const user = await newUser()
    const ago = (days: number) => new Date(Date.now() - days * DAY)
    await db.insert(schema.loginEvents).values([login(user.id, ago(91), "10.1.0.91"), login(user.id, ago(89), "10.1.0.89")])
    await db.insert(schema.authSessions).values({
      id: crypto.randomUUID(),
      token: crypto.randomUUID(),
      userId: user.id,
      expiresAt: new Date(Date.now() - 1000),
      ipAddress: "10.1.0.1",
    })
    const event = (days: number, ip: string) => ({
      id: crypto.randomUUID(),
      emailHash: otp.hashEmail(user.email),
      ip,
      ipHash: otp.hashIp(ip),
      kind: "sent",
      createdAt: ago(days),
    })
    await db.insert(schema.otpEvents).values([event(31, "10.1.0.31"), event(29, "10.1.0.29")])
    const view = (days: number, reason: string) => ({
      id: crypto.randomUUID(),
      userId: user.id,
      reason,
      ip: "unknown",
      createdAt: ago(days),
    })
    await db.insert(schema.authRecordViews).values([view(366, "古い"), view(364, "新しい")])

    const { json } = await call({ email: user.email })
    expect(json.logins.items.map((r: { ip: string }) => r.ip)).toEqual(["10.1.0.89"])
    expect(json.sessions.items).toEqual([])
    expect(json.otpEvents.items.map((r: { ip: string }) => r.ip)).toEqual(["10.1.0.29"])
    expect(json.views.items.map((r: { reason: string }) => r.reason)).toEqual(["新しい"])
  })

  it("閲覧を記録できなければ何も返さず、ログに値を出さない", async () => {
    const user = await newUser()
    await db.insert(schema.loginEvents).values(login(user.id, new Date()))
    // この利用者の閲覧の書き込みだけを、DB のエラーにする
    const name = `fail_view_${user.id.replaceAll("-", "")}`
    await db.execute(
      drizzle.sql.raw(`
        CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused %', NEW.reason; END $$;
        CREATE TRIGGER ${name} BEFORE INSERT ON auth_record_views FOR EACH ROW
          WHEN (NEW.user_id = '${user.id}') EXECUTE FUNCTION ${name}();`)
    )
    const logs = (["log", "warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}))
    try {
      const { status, text } = await call({ email: user.email })
      expect(status).toBe(500)
      expect(text).toBe("")
      expect(await viewsOf(user.id)).toHaveLength(0)
      // console.log は、開発用の SQL の記録（本番では出ない）なので見ない
      const [, warn, error] = logs
      const output = JSON.stringify([...warn.mock.calls, ...error.mock.calls])
      expect(output).toContain("認証の記録を返せませんでした")
      for (const value of [user.email, REASON, "198.51.100.7", "203.0.113.5", "TestBrowser"]) {
        expect(output).not.toContain(value)
      }
    } finally {
      await db.execute(drizzle.sql.raw(`DROP TRIGGER ${name} ON auth_record_views; DROP FUNCTION ${name}();`))
    }
  })

  it("読んでいる間に退会が実行されて閲覧の記録が消えたら、何も返さない（#360）", async () => {
    const { viewAuthRecords } = await import("../infrastructure/authRecordReader")
    const user = await newUser()
    await db.insert(schema.loginEvents).values(login(user.id, new Date()))
    // 閲覧を記録した後の、最初の読み取りの前に、利用者を消す
    const departing = new Proxy(db, {
      get(target, key) {
        const value = Reflect.get(target, key, target)
        if (key !== "insert") return typeof value === "function" ? value.bind(target) : value
        return () => ({
          values: async (row: typeof schema.authRecordViews.$inferInsert) => {
            await target.insert(schema.authRecordViews).values(row)
            await target.delete(schema.users).where(drizzle.eq(schema.users.id, user.id))
          },
        })
      },
    })
    const request = { email: user.email, emailHash: otp.hashEmail(user.email), reason: REASON, ip: "198.51.100.7" }
    await expect(viewAuthRecords(departing, request, new Date())).rejects.toThrow("閲覧の記録")
  })

  it("いない利用者なら見つからないと返し、閲覧の記録は増えない", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const reason = `いない利用者 ${crypto.randomUUID()}`
    const { status, json } = await call({ email: `${crypto.randomUUID()}@example.com`, reason })
    expect(status).toBe(200)
    expect(json).toEqual({ found: false })
    const reasons = (await db.select({ reason: schema.authRecordViews.reason }).from(schema.authRecordViews)).map(
      (r) => r.reason
    )
    expect(reasons).not.toContain(reason)
  })

  it("復号できない値は「読めない」印になり、ほかの値と記録は返る", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const user = await newUser()
    const now = Date.now()
    const broken = crypto.randomUUID()
    await db
      .insert(schema.loginEvents)
      .values([login(user.id, new Date(now - 1000), "203.0.113.5", broken), login(user.id, new Date(now - 2000), "203.0.113.6")])
    await db.execute(
      drizzle.sql`UPDATE login_events SET ip = ${`s1.1.${"A".repeat(60)}`} WHERE id = ${broken}`
    )
    const { status, json } = await call({ email: user.email })
    expect(status).toBe(200)
    expect(json.logins.items).toEqual([
      expect.objectContaining({ ip: { unreadable: true }, userAgent: "TestBrowser/1.0" }),
      expect.objectContaining({ ip: "203.0.113.6", userAgent: "TestBrowser/1.0" }),
    ])
  })

  it("セッションの長い User-Agent は 512 文字で切る", async () => {
    const user = await newUser()
    const id = crypto.randomUUID()
    await db.insert(schema.authSessions).values({
      id,
      token: id,
      userId: user.id,
      expiresAt: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
      ipAddress: "203.0.113.8",
      userAgent: "u".repeat(5000),
    })
    const { json } = await call({ email: user.email })
    expect(json.sessions.items[0]).toMatchObject({ ip: "203.0.113.8", userAgent: "u".repeat(512) })
  })

  it("切り替えの前の行（ip_hash が legacy）は、書き戻し済みなら ip が見え、平文のままなら「読めない」印になる", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const user = await newUser()
    const emailHash = otp.hashEmail(user.email)
    await db.insert(schema.otpEvents).values({
      id: crypto.randomUUID(),
      emailHash,
      ip: "203.0.113.8",
      ipHash: "legacy",
      kind: "attempted",
      createdAt: new Date(Date.now() - 60_000),
    })
    await db.execute(drizzle.sql`
      INSERT INTO otp_events (id, email_hash, ip, ip_hash, kind, created_at)
      VALUES (${crypto.randomUUID()}, ${emailHash}, '203.0.113.9', 'legacy', 'sent', now() AT TIME ZONE 'UTC' - interval '1 day')`)
    const { status, json, text } = await call({ email: user.email })
    expect(status).toBe(200)
    expect(json.otpEvents.items).toEqual([
      expect.objectContaining({ kind: "attempted", ip: "203.0.113.8" }),
      expect.objectContaining({ kind: "sent", ip: { unreadable: true } }),
    ])
    expect(text).not.toContain("203.0.113.9")
  })

  describe("退会した人（#360）", () => {
    /** 利用者を消し、ログイン履歴だけを HMAC に替えて残す（退会の実行の後と同じ形） */
    async function depart(user: { id: string; email: string }) {
      const hash = withEmailHash({ email: user.email }).emailHash
      await db
        .update(schema.loginEvents)
        .set({ userId: null, emailHash: hash })
        .where(drizzle.eq(schema.loginEvents.userId, user.id))
      await db.delete(schema.users).where(drizzle.eq(schema.users.id, user.id))
      departedHashes.push(hash)
      return hash
    }

    async function register(email: string) {
      const id = crypto.randomUUID()
      await db.insert(schema.users).values(withEmailHash({ id, email, name: "太郎" }))
      userIds.push(id)
      return id
    }

    const viewsOfHash = (hash: string) =>
      db.select().from(schema.authRecordViews).where(drizzle.eq(schema.authRecordViews.emailHash, hash))

    it("残っているログイン履歴を印付きで返し、アドレスの HMAC で閲覧を記録する。次の閲覧にはそれが出る", async () => {
      const user = await newUser()
      const other = await newUser()
      const now = Date.now()
      await db.insert(schema.loginEvents).values([login(user.id, new Date(now - 1000)), login(other.id, new Date(now - 500), "192.0.2.99")])
      await depart(other)
      const hash = await depart(user)

      const first = await call({ email: user.email, reason: "1 回目" })
      expect(first.status).toBe(200)
      expect(first.json).toMatchObject({ found: true, sessions: { items: [] }, views: { items: [] } })
      expect(first.json.logins).toEqual({
        items: [
          {
            at: new Date(now - 1000).toISOString(),
            method: "email-otp",
            ip: "203.0.113.5",
            userAgent: "TestBrowser/1.0",
            departed: true,
          },
        ],
        nextCursor: null,
      })
      for (const secret of [hash, user.id, user.email, "192.0.2.99"]) expect(first.text).not.toContain(secret)
      expect(await viewsOfHash(hash)).toEqual([expect.objectContaining({ userId: null, reason: "1 回目" })])

      const second = await call({ email: user.email })
      expect(second.json.views.items).toEqual([expect.objectContaining({ reason: "1 回目", ip: "198.51.100.7" })])
    })

    it("登録し直した人は、前の履歴と今の履歴が新しい順に並び、前の分にだけ印が付く", async () => {
      const user = await newUser()
      const now = Date.now()
      await db.insert(schema.loginEvents).values([login(user.id, new Date(now - 4000), "10.2.0.1"), login(user.id, new Date(now - 3000), "10.2.0.2")])
      const hash = await depart(user)
      await call({ email: user.email, reason: "退会の後の閲覧" })
      const again = await register(user.email)
      await db.insert(schema.loginEvents).values(login(again, new Date(now - 1000), "10.2.0.3"))

      const { json } = await call({ email: user.email })
      expect(json.logins.items.map((r: { ip: string; departed?: boolean }) => [r.ip, r.departed])).toEqual([
        ["10.2.0.3", undefined],
        ["10.2.0.2", true],
        ["10.2.0.1", true],
      ])
      expect(json.views.items.map((r: { reason: string }) => r.reason)).toEqual(["退会の後の閲覧"])
      // 今の利用者がいるので、閲覧は利用者の ID で残る
      expect(await viewsOf(again)).toHaveLength(1)
      expect(await viewsOfHash(hash)).toHaveLength(1)
    })

    it("前の履歴と今の履歴を合わせて 500 件を超えても、続きで最初の 1 件まで見られる", async () => {
      const user = await newUser()
      const base = Date.now() - DAY
      const rows = (userId: string, from: number, length: number) =>
        Array.from({ length }, (_, i) => login(userId, new Date(base + (from + i) * 1000), `10.3.${(from + i) >> 8}.${(from + i) & 255}`))
      await db.insert(schema.loginEvents).values(rows(user.id, 0, 251))
      await depart(user)
      const again = await register(user.email)
      await db.insert(schema.loginEvents).values(rows(again, 251, 250))

      const first = await call({ email: user.email })
      expect(first.json.logins.items).toHaveLength(500)
      const second = await call({ email: user.email, section: "logins", cursor: first.json.logins.nextCursor })
      expect(second.json.logins).toEqual({
        items: [expect.objectContaining({ ip: "10.3.0.0", departed: true })],
        nextCursor: null,
      })
    })

    it("期限を過ぎた履歴しかなければ見つからないと返し、閲覧の記録は増えない", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {})
      const user = await newUser()
      await db.insert(schema.loginEvents).values(login(user.id, new Date(Date.now() - 91 * DAY)))
      const hash = await depart(user)
      const { status, json } = await call({ email: user.email })
      expect(status).toBe(200)
      expect(json).toEqual({ found: false })
      expect(await viewsOfHash(hash)).toHaveLength(0)
    })

    it("閲覧を記録できなければ、退会した人の履歴も返さない", async () => {
      const user = await newUser()
      await db.insert(schema.loginEvents).values(login(user.id, new Date()))
      const hash = await depart(user)
      const name = `fail_view_${user.id.replaceAll("-", "")}`
      await db.execute(
        drizzle.sql.raw(`
          CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
          CREATE TRIGGER ${name} BEFORE INSERT ON auth_record_views FOR EACH ROW
            WHEN (NEW.email_hash = '${hash}') EXECUTE FUNCTION ${name}();`)
      )
      const error = vi.spyOn(console, "error").mockImplementation(() => {})
      try {
        const { status, text } = await call({ email: user.email })
        expect(status).toBe(500)
        expect(text).toBe("")
        const output = JSON.stringify(error.mock.calls)
        for (const value of [user.email, hash, REASON, "203.0.113.5"]) expect(output).not.toContain(value)
      } finally {
        await db.execute(drizzle.sql.raw(`DROP TRIGGER ${name} ON auth_record_views; DROP FUNCTION ${name}();`))
      }
    })
  })

  describe("アドレスを変えた人（#462）", () => {
    const hashOf = (email: string) => withEmailHash({ email }).emailHash
    const former = { formerAddress: true }

    /** 変更の前と後に 1 回ずつログインし、A から B に変えた人 */
    async function moved(now: number) {
      const user = await newUser()
      const newEmail = `moved-${user.id}@example.com`
      emailHashes.push(otp.hashEmail(newEmail))
      await db.insert(schema.loginEvents).values([
        login(user.id, new Date(now - 5000), "10.4.0.1"),
        login(user.id, new Date(now - 1000), "10.4.0.2"),
      ])
      await db.insert(schema.authSessions).values({
        id: crypto.randomUUID(),
        token: crypto.randomUUID(),
        userId: user.id,
        expiresAt: new Date(now + DAY),
        ipAddress: "10.4.0.2",
      })
      await db
        .update(schema.users)
        .set({ email: newEmail, emailHash: hashOf(newEmail) })
        .where(drizzle.eq(schema.users.id, user.id))
      await db.insert(schema.emailChanges).values({
        id: crypto.randomUUID(),
        userId: user.id,
        previousEmailHash: hashOf(user.email),
        ip: "10.4.0.9",
        createdAt: new Date(now - 3000),
      })
      return { ...user, newEmail }
    }
    type Row = { ip: string }
    const ips = (page: { items: Row[] }) => page.items.map(({ ip }) => ip)

    it("前のアドレスで見ると、変更の前と後の記録が印付きで返り、変えた先のアドレスは返らない", async () => {
      const now = Date.now()
      const user = await moved(now)
      const other = await moved(now)
      const { json, text } = await call({ email: user.email, reason: "1 回目" })
      expect(json.found).toBe(true)
      expect(json.logins.items).toMatchObject([
        { ip: "10.4.0.2", ...former },
        { ip: "10.4.0.1", ...former },
      ])
      expect(json.sessions.items).toMatchObject([{ ip: "10.4.0.2", ...former }])
      expect(json.emailChanges).toEqual({
        items: [{ at: new Date(now - 3000).toISOString(), ip: "10.4.0.9", ...former }],
        nextCursor: null,
      })
      for (const value of [user.newEmail, hashOf(user.newEmail), hashOf(user.email), user.id, other.id]) {
        expect(text).not.toContain(value)
      }
      expect(await viewsOf(user.id)).toHaveLength(1)

      const second = await call({ email: user.email })
      expect(second.json.views.items).toMatchObject([{ reason: "1 回目", ...former }])
    })

    it("変えた後のアドレスで見ると、変更の前からの履歴が印なしで続く", async () => {
      const now = Date.now()
      const user = await moved(now)
      const { json, text } = await call({ email: user.newEmail })
      expect(ips(json.logins)).toEqual(["10.4.0.2", "10.4.0.1"])
      expect(json.emailChanges.items).toEqual([{ at: new Date(now - 3000).toISOString(), ip: "10.4.0.9" }])
      expect(text).not.toContain("formerAddress")
      expect(text).not.toContain(user.email)
    })

    it("前のアドレスで登録し直した人がいれば、変えた人の分にだけ印が付き、閲覧は 2 人に 1 行ずつ残る", async () => {
      const now = Date.now()
      const user = await moved(now)
      const again = crypto.randomUUID()
      userIds.push(again)
      await db.insert(schema.users).values(withEmailHash({ id: again, email: user.email }))
      await db.insert(schema.loginEvents).values(login(again, new Date(now - 500), "10.4.0.3"))

      const { json } = await call({ email: user.email })
      expect(json.logins.items.map((row: Row & { formerAddress?: true }) => [row.ip, row.formerAddress])).toEqual([
        ["10.4.0.3", undefined],
        ["10.4.0.2", true],
        ["10.4.0.1", true],
      ])
      expect(await viewsOf(user.id)).toHaveLength(1)
      expect(await viewsOf(again)).toHaveLength(1)
    })

    it("変えた人が退会した後も、前のアドレスから履歴をたどれ、両方の印が付く", async () => {
      const user = await moved(Date.now())
      const hash = hashOf(user.newEmail)
      departedHashes.push(hash)
      for (const table of [schema.loginEvents, schema.emailChanges]) {
        await db.update(table).set({ userId: null, emailHash: hash }).where(drizzle.eq(table.userId, user.id))
      }
      await db.delete(schema.users).where(drizzle.eq(schema.users.id, user.id))

      const marks = { departed: true, ...former }
      const { json, text } = await call({ email: user.email })
      expect(json.logins.items).toMatchObject([
        { ip: "10.4.0.2", ...marks },
        { ip: "10.4.0.1", ...marks },
      ])
      expect(json.emailChanges.items).toMatchObject([{ ip: "10.4.0.9", ...marks }])
      expect(json.sessions.items).toEqual([])
      expect(text).not.toContain(hash)
      const views = await db.select().from(schema.authRecordViews).where(drizzle.eq(schema.authRecordViews.emailHash, hash))
      expect(views).toHaveLength(1)
    })

    it("91 日前に変えた人は、前のアドレスからは見つからない", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {})
      const user = await moved(Date.now())
      await db
        .update(schema.emailChanges)
        .set({ createdAt: new Date(Date.now() - 91 * DAY) })
        .where(drizzle.eq(schema.emailChanges.userId, user.id))
      expect((await call({ email: user.email })).json).toEqual({ found: false })
      expect(await viewsOf(user.id)).toHaveLength(0)
    })
  })

  it("トークンが違えば 404 で、閲覧の記録は増えない", async () => {
    const user = await newUser()
    const { status, text } = await call({ email: user.email }, { token: "wrong-token-wrong-token-wrong-token-00" })
    expect(status).toBe(404)
    expect(text).toBe("")
    expect(await viewsOf(user.id)).toHaveLength(0)
  })
})
