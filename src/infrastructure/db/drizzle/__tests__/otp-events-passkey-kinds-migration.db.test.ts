// @vitest-environment node
import { readFileSync } from "node:fs"
import path from "node:path"
import postgres from "postgres"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

/**
 * otp_events の kind に passkey_registered・passkey_notified を足すマイグレーション（#61 A5）を、実 DB で確かめるテスト
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 * このテスト専用の DB を作って 0007 の手前まで当て、今の kind の行を入れてから 0007 を当てる。終わったら DB を消す。
 * 値を足すだけ（expand）で、今ある行と古いコードの書く値はそのまま通ることを確かめる
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const MIGRATIONS_DIR = path.resolve(__dirname, "../migrations")
const TARGET_TAG = "0007_otp_events_passkey_kinds"
const OLD_KINDS = ["sent", "attempted", "locked", "unlocked", "notified", "alerted"]

type Journal = { entries: Array<{ idx: number; tag: string }> }

/** drizzle の migrator と同じく、`--> statement-breakpoint` で区切って 1 トランザクションで流す */
async function applyMigration(sql: postgres.Sql, tag: string) {
  const file = readFileSync(path.join(MIGRATIONS_DIR, `${tag}.sql`), "utf8")
  await sql.begin(async (tx) => {
    for (const statement of file.split("--> statement-breakpoint")) {
      if (statement.trim()) await tx.unsafe(statement)
    }
  })
}

describe.skipIf(!TEST_DB_URL)("otp_events の kind を足すマイグレーション（実 DB）", () => {
  const dbName = `sm_a5_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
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
    for (const entry of journal.entries.filter((e) => e.idx < target!.idx)) {
      await applyMigration(sql, entry.tag)
    }

    // 当てる前の行（今の kind すべて。alerted は email_hash が NULL）
    for (const [i, kind] of OLD_KINDS.entries()) {
      const hash = kind === "alerted" ? null : "h"
      await sql`INSERT INTO otp_events (id, email_hash, ip, kind) VALUES (${`old${i}`}, ${hash}, '203.0.113.1', ${kind})`
    }
    // 当てる前は、新しい値は入らない
    await expect(
      sql`INSERT INTO otp_events (id, email_hash, ip, kind) VALUES ('pre', 'h', '203.0.113.1', 'passkey_registered')`
    ).rejects.toThrow(/otp_events_kind_check/)

    await applyMigration(sql, TARGET_TAG)
  })

  afterAll(async () => {
    await sql?.end()
    await admin?.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
    await admin?.end()
  })

  it("今ある行はそのまま残る", async () => {
    const rows = await sql<{ kind: string }[]>`SELECT kind FROM otp_events ORDER BY id`
    expect(rows.map((r) => r.kind).sort()).toEqual([...OLD_KINDS].sort())
  })

  it("passkey_registered と passkey_notified が入る", async () => {
    await sql`INSERT INTO otp_events (id, email_hash, ip, kind) VALUES ('n1', 'h', '203.0.113.1', 'passkey_registered')`
    await sql`INSERT INTO otp_events (id, email_hash, ip, kind) VALUES ('n2', 'h', 'unknown', 'passkey_notified')`
    const rows = await sql`SELECT id FROM otp_events WHERE id IN ('n1', 'n2')`
    expect(rows).toHaveLength(2)
  })

  it("今までの値（古いコードが書く値）も入る", async () => {
    for (const [i, kind] of OLD_KINDS.entries()) {
      const hash = kind === "alerted" ? null : "h"
      await sql`INSERT INTO otp_events (id, email_hash, ip, kind) VALUES (${`again${i}`}, ${hash}, '203.0.113.1', ${kind})`
    }
  })

  it("知らない値は断られる", async () => {
    await expect(
      sql`INSERT INTO otp_events (id, email_hash, ip, kind) VALUES ('bad', 'h', 'unknown', 'passkey_deleted')`
    ).rejects.toThrow(/otp_events_kind_check/)
  })

  it("新しい値でも email_hash は必須のまま（alerted だけ NULL を許す）", async () => {
    await expect(
      sql`INSERT INTO otp_events (id, email_hash, ip, kind) VALUES ('nohash', NULL, 'unknown', 'passkey_notified')`
    ).rejects.toThrow(/otp_events_email_hash_check/)
  })
})
