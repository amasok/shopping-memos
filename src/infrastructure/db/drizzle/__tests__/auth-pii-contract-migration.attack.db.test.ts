// @vitest-environment node
import { readFileSync } from "node:fs"
import path from "node:path"
import { drizzle } from "drizzle-orm/postgres-js"
import postgres from "postgres"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { resolveAuthEnv } from "@/infrastructure/auth/env"
import { createAuthRouteHandler } from "@/infrastructure/auth/route"
import { createAuth, SEND_OTP_PATH, SIGN_IN_OTP_PATH } from "@/infrastructure/auth/server"
import { runBackfill } from "@/infrastructure/crypto/backfill"
import { isEnvelope } from "@/infrastructure/crypto/fieldCipher"
import { OtpEventRepository } from "@/modules/identity/infrastructure/OtpEventRepository"
import { waitUntilBlocked } from "@/test/dbRace"
import * as schema from "../schema"

/**
 * migration 0013 の境界（暗号文の形に似た値・空文字・NULL・片方の列だけ平文・2 回流す・書き込み中に当てる）と、
 * 当てた後の DB に期限切れの 'legacy' の検証の行が残っている状態（実 DB）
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

const readMigration = (tag: string) => readFileSync(path.join(MIGRATIONS_DIR, `${tag}.sql`), "utf8")

async function applyMigration(sql: postgres.Sql, tag: string) {
  await sql.begin(async (tx) => {
    for (const statement of readMigration(tag).split("--> statement-breakpoint")) {
      if (statement.trim()) await tx.unsafe(statement)
    }
  })
}

const BODY = "A".repeat(38)
const ENVELOPE = `s1.1.${BODY}`
/** 名前と、その列に入れる値 */
const VALUES: ReadonlyArray<readonly [string, string | null]> = [
  ["envelope", ENVELOPE],
  ["version10", `s1.10.${BODY}`],
  ["null", null],
  ["empty", ""],
  ["short", `s1.1.${"A".repeat(37)}`],
  ["version0", `s1.0.${BODY}`],
  ["version01", `s1.01.${BODY}`],
  ["trailingNewline", `${ENVELOPE}\n`],
  ["leadingNewline", `\n${ENVELOPE}`],
  ["secondLine", `${ENVELOPE}\n203.0.113.5`],
  ["firstLine", `203.0.113.5\n${ENVELOPE}`],
  ["trailingSpace", `${ENVELOPE} `],
  ["base64Padding", `${ENVELOPE}=`],
  ["otherScheme", `s2.1.${BODY}`],
  ["noDot", `s1x1x${BODY}`],
  ["upperCase", `S1.1.${BODY}`],
]

describe.skipIf(!TEST_DB_URL)("migration 0013 への攻撃（実 DB）", () => {
  const dbName = `sm_0013a_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const env = { ...resolveAuthEnv({}), baseURL: ORIGIN, trustedOrigins: [ORIGIN] }
  let admin: postgres.Sql
  let sql: postgres.Sql
  let db: ReturnType<typeof drizzle<typeof schema>>

  beforeAll(async () => {
    admin = postgres(TEST_DB_URL!, { max: 1, onnotice: () => {} })
    await admin.unsafe(`CREATE DATABASE "${dbName}"`)
    const url = new URL(TEST_DB_URL!)
    url.pathname = `/${dbName}`
    sql = postgres(url.toString(), { max: 5, prepare: false, onnotice: () => {} })
    db = drizzle(sql, { schema })
    const journal: { entries: Array<{ idx: number; tag: string }> } = JSON.parse(
      readFileSync(path.join(MIGRATIONS_DIR, "meta/_journal.json"), "utf8")
    )
    const target = journal.entries.find((e) => e.tag === TARGET_TAG)!
    for (const entry of journal.entries.filter((e) => e.idx < target.idx)) await applyMigration(sql, entry.tag)

    await sql`INSERT INTO users (id, name, email, email_hash) VALUES ('u', 'n', 'e', 'eh')`
    for (const [name, value] of VALUES) {
      await sql`INSERT INTO auth_sessions (id, expires_at, token, ip_address, user_agent, user_id)
        VALUES (${name}, now() + interval '1 day', ${name}, ${value}, ${value}, 'u')`
      if (value !== null) {
        await sql`INSERT INTO auth_verifications (id, identifier, value, expires_at)
          VALUES (${name}, ${`id-${name}`}, ${value}, now() - interval '1 minute')`
      }
    }
    // 片方の列だけ平文
    await sql`INSERT INTO auth_sessions (id, expires_at, token, ip_address, user_agent, user_id)
      VALUES ('ipOnly', now() + interval '1 day', 'ipOnly', '203.0.113.5', ${ENVELOPE}, 'u'),
             ('uaOnly', now() + interval '1 day', 'uaOnly', ${ENVELOPE}, 'TestBrowser/1.0', 'u')`

    // リリース A が otp_events に書いている最中（未コミット）に当てる
    const writer = await sql.reserve()
    await writer`BEGIN`
    await writer`SELECT count(*) FROM otp_events`
    await writer`INSERT INTO otp_events (id, email_hash, ip, ip_hash, kind) VALUES ('during1', 'h', ${ENVELOPE}, 'hash', 'sent')`
    const migration = applyMigration(sql, TARGET_TAG)
    await waitUntilBlocked(migration, { url: url.toString() })
    await writer`INSERT INTO otp_events (id, email_hash, ip, ip_hash, kind) VALUES ('during2', 'h', ${ENVELOPE}, 'hash', 'attempted')`
    await writer`COMMIT`
    writer.release()
    await migration
  })

  afterAll(async () => {
    await sql?.end()
    await admin?.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
    await admin?.end()
  })

  const kept = (value: string | null) => value !== null && isEnvelope(value)

  it("暗号文の形の値だけを残す（似ているだけの値・改行つき・空文字は、isEnvelope と同じく平文として消す）", async () => {
    const sessions = await sql`SELECT id, ip_address, user_agent FROM auth_sessions`
    for (const [name, value] of VALUES) {
      const expected = kept(value) ? value : null
      expect(sessions.find((r) => r.id === name), name).toEqual({ id: name, ip_address: expected, user_agent: expected })
    }
    const verifications = await sql`SELECT id, identifier, value FROM auth_verifications`
    for (const [name, value] of VALUES) {
      if (value === null) continue
      expect(verifications.find((r) => r.id === name), name).toEqual(
        kept(value) ? { id: name, identifier: `id-${name}`, value } : { id: name, identifier: "legacy", value: "" }
      )
    }
  })

  it("片方の列だけが平文のセッションは、その列だけが NULL になる", async () => {
    const rows = await sql`SELECT id, ip_address, user_agent FROM auth_sessions WHERE id IN ('ipOnly', 'uaOnly') ORDER BY id`
    expect([...rows]).toEqual([
      { id: "ipOnly", ip_address: null, user_agent: ENVELOPE },
      { id: "uaOnly", ip_address: ENVELOPE, user_agent: null },
    ])
  })

  it("書き込み中に当てても、デッドロックにならず、その行は変わらない", async () => {
    const rows = await sql`SELECT id, ip_hash FROM otp_events WHERE id LIKE 'during%' ORDER BY id`
    expect([...rows]).toEqual([
      { id: "during1", ip_hash: "hash" },
      { id: "during2", ip_hash: "hash" },
    ])
  })

  it("2 回流してもエラーにならず、行は変わらない", async () => {
    const snapshot = async () => ({
      sessions: [...(await sql`SELECT * FROM auth_sessions ORDER BY id`)],
      verifications: [...(await sql`SELECT * FROM auth_verifications ORDER BY id`)],
      events: [...(await sql`SELECT * FROM otp_events ORDER BY id`)],
    })
    const before = await snapshot()
    await applyMigration(sql, TARGET_TAG)
    expect(await snapshot()).toEqual(before)
  })

  it("期限切れの legacy の行（値は空文字）が残っていても、コードの送信と照合ができ、Better Auth の掃除で消える", async () => {
    // 上の境界の行は暗号文の形だが復号できない値を含むので、legacy の行だけを残す
    await sql`DELETE FROM auth_verifications WHERE identifier <> 'legacy'`
    const legacyCount = async () =>
      (await sql`SELECT count(*)::int AS n FROM auth_verifications WHERE identifier = 'legacy'`)[0].n as number
    expect(await legacyCount()).toBeGreaterThan(1)

    // 今のコードは今のスキーマの全部の表を読むので、残りのマイグレーションも当てる
    const journal: { entries: Array<{ idx: number; tag: string }> } = JSON.parse(
      readFileSync(path.join(MIGRATIONS_DIR, "meta/_journal.json"), "utf8")
    )
    const target = journal.entries.find((e) => e.tag === TARGET_TAG)!
    for (const entry of journal.entries.filter((e) => e.idx > target.idx)) await applyMigration(sql, entry.tag)

    const status = await runBackfill(db, "status")
    expect(status.action).toBe("status")

    let otp = ""
    const auth = createAuth({
      db,
      env,
      emailSender: {
        async sendOtp(mail) {
          otp = mail.otp
        },
        async sendNotice() {},
      },
      otpEvents: new OtpEventRepository(db, env.otpEventHmacKey),
      verifyTurnstile: async () => true,
    })
    const route = createAuthRouteHandler({
      handle: (r) => auth.handler(r),
      trustedOrigins: () => env.trustedOrigins,
      passkeyEnabled: () => false,
    })
    const post = (pathname: string, body: unknown) =>
      route(
        new Request(`${ORIGIN}/api/auth${pathname}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
            "x-real-ip": "203.0.113.40",
            "x-turnstile-token": "ok",
          },
          body: JSON.stringify(body),
        })
      )
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const email = "after@example.com"
      expect((await post(SEND_OTP_PATH, { email, type: "sign-in" })).status).toBe(200)
      expect((await post(SIGN_IN_OTP_PATH, { email, otp })).status).toBe(200)
    } finally {
      log.mockRestore()
    }
    expect(await legacyCount()).toBe(0)
  })
})
