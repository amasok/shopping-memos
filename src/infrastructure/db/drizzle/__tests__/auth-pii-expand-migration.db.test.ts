// @vitest-environment node
import { readFileSync } from "node:fs"
import path from "node:path"
import postgres from "postgres"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

/**
 * otp_events.ip_hash を足すマイグレーション（#306 の段階 1）を、実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 * このテスト専用の DB に 0011 の手前まで当て、前のコードが書いた行を入れてから 0011 を当てる。終わったら DB を消す
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const MIGRATIONS_DIR = path.resolve(__dirname, "../migrations")
const TARGET_TAG = "0011_306_auth_pii_expand"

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

it("足すだけのマイグレーションで、消す・変える・NOT NULL にする文がない", () => {
  expect(readMigration(TARGET_TAG)).not.toMatch(
    /\b(DROP|DELETE FROM|TRUNCATE|RENAME|ALTER COLUMN|UPDATE "|INSERT|NOT NULL|UNIQUE)\b/i
  )
})

describe.skipIf(!TEST_DB_URL)("otp_events.ip_hash を足すマイグレーション（実 DB）", () => {
  const dbName = `sm_306_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  let admin: postgres.Sql
  let sql: postgres.Sql

  beforeAll(async () => {
    admin = postgres(TEST_DB_URL!, { max: 1, onnotice: () => {} })
    await admin.unsafe(`CREATE DATABASE "${dbName}"`)
    const url = new URL(TEST_DB_URL!)
    url.pathname = `/${dbName}`
    sql = postgres(url.toString(), { max: 1, onnotice: () => {} })
    const journal: Journal = JSON.parse(readFileSync(path.join(MIGRATIONS_DIR, "meta/_journal.json"), "utf8"))
    const target = journal.entries.find((e) => e.tag === TARGET_TAG)
    expect(target, `${TARGET_TAG} が _journal.json にない`).toBeDefined()
    for (const entry of journal.entries.filter((e) => e.idx < target!.idx)) await applyMigration(sql, entry.tag)
    await sql`INSERT INTO otp_events (id, email_hash, ip, kind) VALUES ('old', 'h', '203.0.113.5', 'locked')`
    await applyMigration(sql, TARGET_TAG)
  })

  afterAll(async () => {
    await sql?.end()
    await admin?.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
    await admin?.end()
  })

  it("前からある行は変わらず、ip_hash は NULL になる", async () => {
    const [row] = await sql`SELECT ip, kind, ip_hash FROM otp_events WHERE id = 'old'`
    expect(row).toEqual({ ip: "203.0.113.5", kind: "locked", ip_hash: null })
  })

  it("ip_hash を知らない前のコードも、記録を書けて IP で引ける", async () => {
    await sql`INSERT INTO otp_events (id, email_hash, ip, kind) VALUES ('new', 'h', '203.0.113.5', 'sent')`
    expect(await sql`SELECT id FROM otp_events WHERE email_hash = 'h' AND ip = '203.0.113.5'`).toHaveLength(2)
  })

  it("ip_hash で引くインデックスがあり、前のインデックスも残っている", async () => {
    const rows = await sql<{ indexname: string }[]>`
      SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'otp_events'`
    expect(rows.map((r) => r.indexname)).toEqual(
      expect.arrayContaining(["otp_events_email_ip_hash_kind_created_idx", "otp_events_email_ip_kind_created_idx"])
    )
  })
})
