// @vitest-environment node
import { readFileSync } from "node:fs"
import path from "node:path"
import postgres from "postgres"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

/**
 * アドレスを変えた記録の表を足すマイグレーション（#462 の 1.1）を確かめる
 *
 * 実 DB の分は DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 * このテスト専用の DB に 0025 の手前まで当て、今の行を入れてから 0025 を当てる。終わったら DB を消す
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const MIGRATIONS_DIR = path.resolve(__dirname, "../migrations")
const TARGET_TAG = "0025_462_email_changes_expand"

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

it("足すだけのマイグレーションで、今ある表には外部キーの参照のほか触らない", () => {
  const sql = readMigration(TARGET_TAG)
  const statements = sql.replace(/^--(?!>).*$/gm, "").split("--> statement-breakpoint").map((s) => s.trim())
  expect(statements).toHaveLength(7)
  expect(statements[0]).toBe("SET LOCAL lock_timeout = '5s';")
  for (const statement of statements.slice(1)) {
    expect(statement).toMatch(
      /^(CREATE TABLE "email_changes"|ALTER TABLE "email_changes" ADD CONSTRAINT|CREATE INDEX "\w+" ON "email_changes")/
    )
  }
  expect(sql).not.toMatch(/\b(DROP|DELETE FROM|TRUNCATE|RENAME|ALTER COLUMN|INSERT)\b/i)
})

describe.skipIf(!TEST_DB_URL)("アドレスを変えた記録のマイグレーション（実 DB）", () => {
  const dbName = `sm_462_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  let admin: postgres.Sql
  let sql: postgres.Sql

  const change = (id: string, userId: string | null, emailHash: string | null) =>
    sql`INSERT INTO email_changes (id, user_id, email_hash, previous_email_hash, ip, created_at)
      VALUES (${id}, ${userId}, ${emailHash}, 'h-before', 'x', now())`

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
    for (const id of ["stay", "leave"]) {
      await sql`INSERT INTO users (id, email, email_hash) VALUES (${id}, 'x', ${`h-${id}`})`
    }
    await applyMigration(sql, TARGET_TAG)
  })

  afterAll(async () => {
    await sql?.end()
    await admin?.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
    await admin?.end()
  })

  it("前の版の退会の実行（この表を知らない）が通り、その人の行だけが一緒に消える", async () => {
    await change("stay-1", "stay", null)
    await change("leave-1", "leave", null)
    // 前の版は、ログイン履歴だけを利用者から外して、利用者を消す
    await sql.begin(async (tx) => {
      await tx`UPDATE login_events SET user_id = NULL, email_hash = 'h-leave' WHERE user_id = 'leave'`
      await tx`DELETE FROM users WHERE id = 'leave'`
    })
    expect([...(await sql`SELECT id FROM email_changes ORDER BY id`)]).toEqual([{ id: "stay-1" }])
    expect([...(await sql`SELECT id FROM users`)]).toEqual([{ id: "stay" }])
  })

  it("利用者の ID と HMAC の両方がある行と、どちらもない行は断る", async () => {
    await expect(change("both", "stay", "h")).rejects.toThrow(/email_changes_subject_check/)
    await expect(change("none", null, null)).rejects.toThrow(/email_changes_subject_check/)
    await change("departed", null, "h-gone")
  })
})
