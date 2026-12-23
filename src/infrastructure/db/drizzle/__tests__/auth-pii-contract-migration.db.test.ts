// @vitest-environment node
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"
import { drizzle } from "drizzle-orm/postgres-js"
import postgres from "postgres"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { resolveAuthEnv } from "@/infrastructure/auth/env"
import { createAuthRouteHandler } from "@/infrastructure/auth/route"
import { createAuth, SEND_OTP_PATH, SIGN_IN_OTP_PATH } from "@/infrastructure/auth/server"
import { ENVELOPE_SQL_PATTERN } from "@/infrastructure/crypto/fieldCipher"
import { purgeAuthRecords } from "@/modules/identity/infrastructure/authRecordPurge"
import { OtpEventRepository } from "@/modules/identity/infrastructure/OtpEventRepository"
import * as schema from "../schema"

/**
 * 平文を片付ける migration 0013（#306 の段階 4）を、0012 まで当てた DB に、平文の行が残ったまま当てて確かめる（実 DB）。
 * Preview の DB は書き戻し（encrypt）をせずにこの状態で当たる。当てた後に、今のコードでログイン・コードの送信と照合・
 * セッションの継続・掃除が動くことも確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const MIGRATIONS_DIR = path.resolve(__dirname, "../migrations")
const TARGET_TAG = "0013_306_auth_pii_contract"
const ORIGIN = "http://localhost:3000"
const IP = "203.0.113.5"
const USER_AGENT = "TestBrowser/1.0"
const MIN = 60 * 1000
const DAY = 24 * 60 * MIN

type Journal = { entries: Array<{ idx: number; tag: string }> }

const readMigration = (tag: string) => readFileSync(path.join(MIGRATIONS_DIR, `${tag}.sql`), "utf8")

/** drizzle の migrator と同じく、`--> statement-breakpoint` で区切って 1 トランザクションで流す */
async function applyMigration(sql: postgres.Sql, tag: string) {
  await sql.begin(async (tx) => {
    for (const statement of readMigration(tag).split("--> statement-breakpoint")) {
      if (statement.trim()) await tx.unsafe(statement)
    }
  })
}

describe("migration 0013 の SQL", () => {
  /** migrate-production.yml の「Check migrations are expand-only」と同じ判定。当たった行を返す */
  function contractHits(tag: string): string {
    const workflow = readFileSync(path.resolve(process.cwd(), ".github/workflows/migrate-production.yml"), "utf8")
    const pattern = /^\s*pattern='(.+)'$/m.exec(workflow)?.[1]
    expect(pattern, "migrate-production.yml の pattern が見つからない").toBeTruthy()
    const input = readMigration(tag)
      .split("\n")
      .filter((line) => !/^\s*--/.test(line))
      .join("\n")
    const { status, stdout } = spawnSync("grep", ["-iE", pattern!], { input, encoding: "utf8" })
    expect([0, 1]).toContain(status)
    return stdout
  }

  it("migrate-production.yml の expand の確かめに当たる文がない", () => {
    expect(contractHits(TARGET_TAG)).toBe("")
    // 確かめ方そのもの: 制約を消す 0009 は当たる
    expect(contractHits("0009_297_email_hash_contract")).toContain("DROP CONSTRAINT")
  })

  it("暗号文の形の判定は、書き戻しと同じ正規表現を使う", () => {
    expect(readMigration(TARGET_TAG).split(`!~ '${ENVELOPE_SQL_PATTERN}'`)).toHaveLength(4)
  })
})

describe.skipIf(!TEST_DB_URL)("平文の残った DB に migration 0013 を当てる（実 DB）", () => {
  const dbName = `sm_0013_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const env = { ...resolveAuthEnv({}), baseURL: ORIGIN, trustedOrigins: [ORIGIN] }
  let admin: postgres.Sql
  let sql: postgres.Sql
  let db: ReturnType<typeof drizzle<typeof schema>>
  let repo: OtpEventRepository
  let route: (request: Request) => Promise<Response>
  const mails: { to: string; otp: string }[] = []
  /** migration の前にログインした利用者。old は平文、fresh は暗号文のままのセッション */
  let old: { email: string; userId: string; cookie: string }
  let fresh: { email: string; userId: string; cookie: string }
  let freshBefore: postgres.Row
  const PENDING_EMAIL = "pending@example.com"

  const call = (method: string, pathname: string, { body, cookie, ip = IP }: { body?: unknown; cookie?: string; ip?: string } = {}) =>
    route(
      new Request(`${ORIGIN}/api/auth${pathname}`, {
        method,
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          "user-agent": USER_AGENT,
          "x-real-ip": ip,
          "x-turnstile-token": "ok",
          ...(cookie ? { cookie } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    )
  const send = (email: string, ip?: string) => call("POST", SEND_OTP_PATH, { body: { email, type: "sign-in" }, ip })
  const signIn = (email: string, otp: string, ip?: string) => call("POST", SIGN_IN_OTP_PATH, { body: { email, otp }, ip })
  const lastOtp = (email: string) => mails.findLast((m) => m.to === email)!.otp

  async function login(email: string, ip?: string) {
    expect((await send(email, ip)).status).toBe(200)
    const res = await signIn(email, lastOtp(email), ip)
    expect(res.status).toBe(200)
    const cookie = res.headers
      .getSetCookie()
      .map((line) => line.split(";")[0])
      .join("; ")
    return { email, cookie, userId: (await res.json()).user.id as string }
  }

  beforeAll(async () => {
    admin = postgres(TEST_DB_URL!, { max: 1, onnotice: () => {} })
    await admin.unsafe(`CREATE DATABASE "${dbName}"`)
    const url = new URL(TEST_DB_URL!)
    url.pathname = `/${dbName}`
    sql = postgres(url.toString(), { max: 5, prepare: false, onnotice: () => {} })
    const journal: Journal = JSON.parse(readFileSync(path.join(MIGRATIONS_DIR, "meta/_journal.json"), "utf8"))
    const target = journal.entries.find((e) => e.tag === TARGET_TAG)
    expect(target, `${TARGET_TAG} が _journal.json にない`).toBeDefined()
    for (const entry of journal.entries.filter((e) => e.idx < target!.idx)) await applyMigration(sql, entry.tag)

    db = drizzle(sql, { schema })
    repo = new OtpEventRepository(db, env.otpEventHmacKey)
    const auth = createAuth({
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
    })
    route = createAuthRouteHandler({
      handle: (r) => auth.handler(r),
      trustedOrigins: () => env.trustedOrigins,
      passkeyEnabled: () => false,
    })

    // 切り替えの前のコードが書いた形にする（列の型を通さず、平文と ip_hash の NULL を入れる）
    old = await login("old@example.com", "203.0.113.21")
    fresh = await login("fresh@example.com", "203.0.113.22")
    await sql`UPDATE auth_sessions SET ip_address = ${IP}, user_agent = ${USER_AGENT} WHERE user_id = ${old.userId}`
    await sql`UPDATE users SET image = 'https://example.com/a.png' WHERE id = ${old.userId}`
    await sql`INSERT INTO auth_verifications (id, identifier, value, expires_at)
      VALUES ('plain', ${`sign-in-otp-${PENDING_EMAIL}`}, 'hash-of-code:0', ${new Date(Date.now() + 5 * MIN).toISOString()})`
    await sql`DELETE FROM otp_events WHERE email_hash = ${repo.hashEmail(old.email)}`
    // 24 時間以内の行も残っている（Preview は待たずに当てるため）
    for (const [id, kind, ago] of [
      ["locked", "locked", 60 * MIN],
      ["sent", "sent", 50 * MIN],
      ["old", "sent", 29 * DAY],
    ] as const) {
      await sql`INSERT INTO otp_events (id, email_hash, ip, kind, created_at)
        VALUES (${id}, ${repo.hashEmail(old.email)}, ${IP}, ${kind}, ${new Date(Date.now() - ago).toISOString().replace("Z", "")})`
    }
    freshBefore = (await sql`SELECT * FROM auth_sessions WHERE user_id = ${fresh.userId}`)[0]
    await applyMigration(sql, TARGET_TAG)
  })

  afterAll(async () => {
    await sql?.end()
    await admin?.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
    await admin?.end()
  })

  it("平文のセッションは IP と User-Agent だけが NULL になり、暗号文のセッションは変わらない", async () => {
    const [row] = await sql`SELECT ip_address, user_agent FROM auth_sessions WHERE user_id = ${old.userId}`
    expect(row).toEqual({ ip_address: null, user_agent: null })
    expect(freshBefore.ip_address).toMatch(/^s1\.1\./)
    expect((await sql`SELECT * FROM auth_sessions WHERE user_id = ${fresh.userId}`)[0]).toEqual(freshBefore)
  })

  it("ip_hash のない行は legacy になり、ほかの値は変わらず、ip_hash は NOT NULL になる", async () => {
    const rows = await sql`SELECT id, ip, ip_hash, kind FROM otp_events WHERE id IN ('locked', 'sent', 'old') ORDER BY id`
    expect([...rows]).toEqual([
      { id: "locked", ip: IP, ip_hash: "legacy", kind: "locked" },
      { id: "old", ip: IP, ip_hash: "legacy", kind: "sent" },
      { id: "sent", ip: IP, ip_hash: "legacy", kind: "sent" },
    ])
    const hashed = await sql`SELECT DISTINCT ip_hash FROM otp_events WHERE email_hash = ${repo.hashEmail(fresh.email)}`
    expect([...hashed]).toEqual([{ ip_hash: repo.hashIp("203.0.113.22") }])
    await expect(
      sql`INSERT INTO otp_events (id, email_hash, ip, kind) VALUES ('x', 'h', ${IP}, 'sent')`
    ).rejects.toMatchObject({ code: "23502" })
  })

  it("画像の URL は消え、使わないインデックスは残る", async () => {
    expect(await sql`SELECT id FROM users WHERE image IS NOT NULL`).toHaveLength(0)
    expect(
      await sql`SELECT indexname FROM pg_indexes WHERE indexname = 'otp_events_email_ip_kind_created_idx'`
    ).toHaveLength(1)
  })

  it("平文だったセッションでも、ログインが続く", async () => {
    for (const { cookie, email } of [old, fresh]) {
      const res = await call("GET", "/get-session", { cookie })
      expect(res.status).toBe(200)
      expect((await res.json()).user.email).toBe(email)
    }
  })

  it("平文の検証の行はメールアドレスも値も消え、そのコードは期限切れになり、送り直せばログインできる", async () => {
    const [row] = await sql`SELECT identifier, value FROM auth_verifications WHERE id = 'plain'`
    expect(row).toEqual({ identifier: "legacy", value: "" })
    const expired = await signIn(PENDING_EMAIL, "123456", "203.0.113.23")
    expect(expired.status).toBe(400)
    expect((await expired.json()).code).toBe("OTP_EXPIRED")
    await login(PENDING_EMAIL, "203.0.113.23")
  })

  it("平文の otp_events が残った利用者も、同じ IP からログインでき、ip は読まない", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      await login(old.email, IP)
      expect(log).not.toHaveBeenCalled()
    } finally {
      log.mockRestore()
    }
    const rows = await sql`SELECT kind FROM otp_events
      WHERE email_hash = ${repo.hashEmail(old.email)} AND ip_hash = ${repo.hashIp(IP)} ORDER BY kind`
    expect(rows.map((r) => r.kind)).toEqual(["attempted", "sent", "unlocked"])
  })

  it("掃除は、期限の切れた legacy の検証の行と、30 日を過ぎた平文の otp_events を消す", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      await purgeAuthRecords(db, new Date(Date.now() + 10 * MIN))
      expect(await sql`SELECT id FROM auth_verifications WHERE id = 'plain'`).toHaveLength(0)
      expect(await sql`SELECT id FROM otp_events WHERE id = 'old'`).toHaveLength(1)
      await purgeAuthRecords(db, new Date(Date.now() + 2 * DAY))
      expect(await sql`SELECT id FROM otp_events WHERE id = 'old'`).toHaveLength(0)
      expect(await sql`SELECT id FROM otp_events WHERE id = 'locked'`).toHaveLength(1)
      // この DB には、あとの migration で足すグループの招待の表（#300）がまだない。ほかの掃除は止まらない
      const failures = log.mock.calls.map(([message]) => String(message)).filter((message) => !message.includes("グループの"))
      expect(failures).toEqual([])
    } finally {
      log.mockRestore()
    }
    expect((await call("GET", "/get-session", { cookie: old.cookie })).status).toBe(200)
  })
})
