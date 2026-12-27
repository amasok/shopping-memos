// @vitest-environment node
import { migrate } from "drizzle-orm/postgres-js/migrator"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { withEmailHash } from "@/test/userRows"

/**
 * 調査用の API（#306 の design D7）を壊しにいく実 DB のテスト。
 * 全利用者の件数を正確に見るためと、テーブルを壊すテストのために、このファイル専用の DB を作って消す。
 *
 * DB_TEST_URL があるときだけ流す。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const DB_NAME = `sm_authrec_attack_${Date.now()}_${process.pid}`
const TOKEN = "investigation-token-for-tests-0123456789"
const DAY = 24 * 60 * 60 * 1000
const SECTIONS = ["logins", "sessions", "otpEvents", "views", "emailChanges"] as const
type Section = (typeof SECTIONS)[number]

describe.skipIf(!TEST_DB_URL)("調査用の API への攻撃（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let sql: typeof import("drizzle-orm").sql
  let enc: typeof import("@/infrastructure/db/drizzle/encryptedText").encodeEncryptedValue
  let POST: typeof import("@/app/api/maintenance/auth-records/route").POST
  let otp: import("@/modules/identity/infrastructure/OtpEventRepository").OtpEventRepository
  let admin: import("postgres").Sql

  beforeAll(async () => {
    const postgres = (await import("postgres")).default
    admin = postgres(TEST_DB_URL!, { max: 1 })
    await admin.unsafe(`CREATE DATABASE "${DB_NAME}"`)
    const url = new URL(TEST_DB_URL!)
    url.pathname = `/${DB_NAME}`
    vi.stubEnv("DATABASE_URL", url.toString())
    db = (await import("@/infrastructure/db/drizzle/client")).db
    await migrate(db, { migrationsFolder: "src/infrastructure/db/drizzle/migrations" })
    schema = await import("@/infrastructure/db/drizzle/schema")
    sql = (await import("drizzle-orm")).sql
    enc = (await import("@/infrastructure/db/drizzle/encryptedText")).encodeEncryptedValue
    POST = (await import("@/app/api/maintenance/auth-records/route")).POST
    const { OtpEventRepository } = await import("@/modules/identity/infrastructure/OtpEventRepository")
    const { resolveAuthEnv } = await import("@/infrastructure/auth/env")
    otp = new OtpEventRepository(db, resolveAuthEnv(process.env).otpEventHmacKey)
  }, 60_000)

  beforeEach(async () => {
    vi.stubEnv("AUTH_INVESTIGATION_TOKEN", TOKEN)
    vi.stubEnv("MAINTENANCE_TOKEN", undefined)
    await db.execute(sql`TRUNCATE users, otp_events CASCADE`)
  })

  afterEach(() => vi.restoreAllMocks())

  afterAll(async () => {
    await db?.$client.end()
    await admin?.unsafe(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`)
    await admin?.end()
    vi.unstubAllEnvs()
  })

  async function newUser() {
    const id = crypto.randomUUID()
    const email = `${id}@example.com`
    await db.insert(schema.users).values(withEmailHash({ id, email, name: "太郎" }))
    return { id, email, hash: otp.hashEmail(email) }
  }
  type User = Awaited<ReturnType<typeof newUser>>

  async function call(body: Record<string, unknown>) {
    const res = await POST(
      new Request("http://localhost/api/maintenance/auth-records", {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "x-real-ip": "198.51.100.7" },
        body: JSON.stringify({ reason: "攻撃のテスト", ...body }),
      })
    )
    const text = await res.text()
    return { status: res.status, text, json: text ? JSON.parse(text) : null }
  }

  /** 1 種類の行を足す。label は、応答で行を見分ける値（userAgent・ip・reason） */
  async function add(section: Section, user: User, rows: { id: string; label: string; at: Date }[]) {
    if (section === "logins") {
      await db.insert(schema.loginEvents).values(
        rows.map((r) => ({
          id: r.id,
          userId: user.id,
          method: "passkey",
          ip: "unknown",
          userAgent: r.label,
          createdAt: r.at,
        }))
      )
    } else if (section === "sessions") {
      await db.insert(schema.authSessions).values(
        rows.map((r) => ({
          id: r.id,
          token: `t-${r.id}`,
          userId: user.id,
          expiresAt: new Date(Date.now() + DAY),
          userAgent: r.label,
          createdAt: r.at,
        }))
      )
    } else if (section === "otpEvents") {
      await db
        .insert(schema.otpEvents)
        .values(
          rows.map((r) => ({
            id: r.id,
            emailHash: user.hash,
            ip: r.label,
            ipHash: otp.hashIp(r.label),
            kind: "sent",
            createdAt: r.at,
          }))
        )
    } else if (section === "emailChanges") {
      await db.insert(schema.emailChanges).values(
        rows.map((r) => ({ id: r.id, userId: user.id, previousEmailHash: `before-${user.id}`, ip: r.label, createdAt: r.at }))
      )
    } else {
      await db
        .insert(schema.authRecordViews)
        .values(rows.map((r) => ({ id: r.id, userId: user.id, reason: r.label, ip: "unknown", createdAt: r.at })))
    }
  }

  const labelOf = (section: Section, item: Record<string, string>) =>
    section === "otpEvents" || section === "emailChanges" ? item.ip : section === "views" ? item.reason : item.userAgent

  async function readAll(section: Section, user: User) {
    const labels: string[] = []
    let cursor: string | undefined
    for (let page = 0; page < 10; page++) {
      const { status, json } = await call({ email: user.email, section, ...(cursor && { cursor }) })
      expect(status).toBe(200)
      // 最初の 1 回は、この閲覧の前の views も返す
      labels.push(...json[section].items.map((item: Record<string, string>) => labelOf(section, item)))
      cursor = json[section].nextCursor ?? undefined
      if (!cursor) return labels
    }
    throw new Error("続きが終わらない")
  }

  it.each(SECTIONS)(
    "%s: 同じ日時の 1001 件が続きの境目をまたいでも、落とさず重ねない",
    async (section) => {
      const user = await newUser()
      const at = new Date(Date.now() - 60_000)
      // 大文字・小文字・記号が混ざる ID で、並びと境目の比べ方がそろうかを見る
      const prefixes = ["a", "A", "_", "-", "Z", "z", "0"]
      const rows = Array.from({ length: 1001 }, (_, i) => ({
        id: `${prefixes[i % prefixes.length]}${i}-${section}`,
        label: `row-${i}`,
        at,
      }))
      await add(section, user, rows)
      const labels = await readAll(section, user)
      expect(labels).toHaveLength(1001)
      expect(new Set(labels).size).toBe(1001)
    },
    60_000
  )

  it.each(SECTIONS)("%s: 続きを取る間に行が増えても減っても、残りを重ねずに返す", async (section) => {
    const user = await newUser()
    const base = Date.now() - DAY
    const row = (i: number) => ({ id: `${section}-${i}`, label: `row-${i}`, at: new Date(base + i * 1000) })
    await add(
      section,
      user,
      Array.from({ length: 502 }, (_, i) => row(i))
    )
    const first = await call({ email: user.email, section })
    expect(first.json[section].items).toHaveLength(500)
    // 新しい行が増え、続きの境目の行（row-2）が消える
    await add(section, user, [row(1000)])
    const table = {
      logins: "login_events",
      sessions: "auth_sessions",
      otpEvents: "otp_events",
      views: "auth_record_views",
      emailChanges: "email_changes",
    }[section]
    await db.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE id = ${`${section}-2`}`)
    const second = await call({ email: user.email, section, cursor: first.json[section].nextCursor })
    expect(second.json[section].items.map((r: Record<string, string>) => labelOf(section, r))).toEqual([
      "row-1",
      "row-0",
    ])
    expect(second.json[section].nextCursor).toBeNull()
  })

  it.each(SECTIONS)("%s: どんな続きの値でも、ほかの利用者の記録は混ざらない", async (section) => {
    const user = await newUser()
    const other = await newUser()
    await add(section, other, [{ id: `other-${section}`, label: "other-secret", at: new Date(Date.now() - 5000) }])
    await add(section, user, [{ id: `mine-${section}`, label: "mine", at: new Date(Date.now() - 6000) }])
    for (const cursor of [
      `2099-12-31T23:59:59.999999~${"z".repeat(128)}`,
      `${new Date(Date.now() - 5000).toISOString().slice(0, -1)}999~other-${section}`,
    ]) {
      const { status, json, text } = await call({ email: user.email, section, cursor })
      expect(status).toBe(200)
      expect(json[section].items.map((r: Record<string, string>) => labelOf(section, r))).toEqual(["mine"])
      expect(text).not.toContain("other-secret")
    }
    const oldest = await call({ email: user.email, section, cursor: "2000-01-01T00:00:00.000000~a" })
    expect(oldest.status).toBe(200)
    expect(oldest.json[section]).toEqual({ items: [], nextCursor: null })
  })

  it("全利用者の件数は、この閲覧と 30 日より前の閲覧を数えない", async () => {
    const user = await newUser()
    const other = await newUser()
    const first = await call({ email: user.email })
    expect(first.json.recentViews).toEqual({ count: 0, lastAt: null })

    await db.execute(sql`TRUNCATE auth_record_views`)
    const within = new Date(Date.now() - 30 * DAY + 60_000)
    await add("views", other, [
      { id: "old", label: "古い", at: new Date(Date.now() - 30 * DAY - 60_000) },
      { id: "new", label: "新しい", at: within },
    ])
    const second = await call({ email: user.email })
    expect(second.json.recentViews).toEqual({ count: 1, lastAt: within.toISOString() })
  })

  it("7 つの暗号化した列は、どれが読めなくてもその値だけが印になり、暗号文もログの値も出ない", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const user = await newUser()
    const at = new Date(Date.now() - 1000)
    for (const section of SECTIONS) await add(section, user, [{ id: `b-${section}`, label: "203.0.113.5", at }])

    // 知らない鍵の番号・別の列の暗号文・壊れた暗号文・空の文字列
    const unknownKey = `s1.9.${"A".repeat(60)}`
    const wrongColumn = enc("203.0.113.99", { table: "users", column: "name" })
    const broken = `s1.1.${"B".repeat(60)}`
    await db.execute(sql`UPDATE login_events SET ip = ${unknownKey}, user_agent = ${wrongColumn}`)
    await db.execute(sql`UPDATE auth_sessions SET ip_address = ${broken}, user_agent = ${wrongColumn}`)
    await db.execute(sql`UPDATE otp_events SET ip = ${wrongColumn}`)
    await db.execute(sql`UPDATE auth_record_views SET reason = '', ip = ${broken} WHERE id = 'b-views'`)

    const { status, json, text } = await call({ email: user.email })
    const bad = { unreadable: true }
    expect(status).toBe(200)
    expect(json.logins.items[0]).toMatchObject({ method: "passkey", ip: bad, userAgent: bad })
    expect(json.sessions.items[0]).toMatchObject({ ip: bad, userAgent: bad })
    expect(json.otpEvents.items[0]).toMatchObject({ kind: "sent", ip: bad })
    expect(json.views.items[0]).toMatchObject({ reason: bad, ip: bad })
    for (const value of [unknownKey, wrongColumn, broken, "203.0.113.99"]) {
      expect(text).not.toContain(value)
      expect(JSON.stringify(error.mock.calls)).not.toContain(value)
    }
  })

  it.each(["login_events", "auth_sessions", "otp_events"])(
    "記録のあとに %s が読めなければ、中身のない 500 で、閲覧の記録は残る",
    async (table) => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {})
      const user = await newUser()
      await add("logins", user, [{ id: "one", label: "SecretBrowser", at: new Date() }])
      await db.execute(sql`ALTER TABLE ${sql.identifier(table)} RENAME TO hidden_table`)
      try {
        const { status, text } = await call({ email: user.email })
        expect(status).toBe(500)
        expect(text).toBe("")
        const output = JSON.stringify(error.mock.calls)
        expect(output).toContain("認証の記録を返せませんでした")
        for (const value of [user.email, user.id, user.hash, "攻撃のテスト", "198.51.100.7", "SecretBrowser"]) {
          expect(output).not.toContain(value)
        }
        expect(await db.select({ id: schema.authRecordViews.id }).from(schema.authRecordViews)).toHaveLength(1)
      } finally {
        await db.execute(sql`ALTER TABLE hidden_table RENAME TO ${sql.identifier(table)}`)
      }
    }
  )
})
