// @vitest-environment node
import { readFileSync } from "node:fs"
import path from "node:path"
import postgres from "postgres"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

/**
 * E2EE の表と users.last_seen_at を足すマイグレーション（#299 の段階 1）を、実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 * このテスト専用の DB に 0010 の手前まで当て、利用者の行を入れてから 0010 を当てる。終わったら DB を消す
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const MIGRATIONS_DIR = path.resolve(__dirname, "../migrations")
const TARGET_TAG = "0010_299_e2ee_expand"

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

it("足すだけのマイグレーションで、消す・変える文がない", () => {
  expect(readMigration(TARGET_TAG)).not.toMatch(/\b(DROP|DELETE FROM|TRUNCATE|RENAME|ALTER COLUMN|UPDATE "|INSERT)\b/i)
})

describe.skipIf(!TEST_DB_URL)("E2EE の表を足すマイグレーション（実 DB）", () => {
  const dbName = `sm_299_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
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
    await sql`INSERT INTO users (id, email, email_hash, created_at, updated_at)
      VALUES ('old', 'x', 'h-old', '2020-01-01', '2020-01-01')`
    await applyMigration(sql, TARGET_TAG)
  })

  afterAll(async () => {
    await sql?.end()
    await admin?.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
    await admin?.end()
  })

  it("前からいる利用者の last_seen_at は、当てた時刻で埋まり、ほかの列は変わらない", async () => {
    const [row] = await sql`SELECT last_seen_at > now() - interval '5 minutes' AS recent, updated_at::text FROM users WHERE id = 'old'`
    expect(row).toMatchObject({ recent: true, updated_at: "2020-01-01 00:00:00" })
  })

  it("last_seen_at を知らない古いコードも利用者を作れる", async () => {
    await sql`INSERT INTO users (id, email, email_hash) VALUES ('new', 'x', 'h-new')`
    const [row] = await sql`SELECT last_seen_at FROM users WHERE id = 'new'`
    expect(row.last_seen_at).toBeInstanceOf(Date)
  })

  it("消していない同じ組の包みは 1 つだけ。論理削除した後は、また入れられる", async () => {
    const insert = (id: string) =>
      sql`INSERT INTO e2ee_key_wraps (id, user_id, kind, ref, target, target_version, wrapped)
        VALUES (${id}, 'old', 'recovery', 'recovery', 'account', 1, 'w1.x')`
    await insert("w1")
    await expect(insert("w2")).rejects.toThrow(/e2ee_key_wraps_active_idx/)
    await sql`UPDATE e2ee_key_wraps SET deleted_at = now() WHERE id = 'w1'`
    await insert("w2")
    expect(await sql`SELECT id FROM e2ee_key_wraps ORDER BY id`).toHaveLength(2)
  })

  it("利用者を消すと、鍵の組と包みも消える", async () => {
    await sql`INSERT INTO e2ee_key_sets (user_id) VALUES ('old')`
    await sql`DELETE FROM users WHERE id = 'old'`
    expect(await sql`SELECT 1 FROM e2ee_key_sets`).toHaveLength(0)
    expect(await sql`SELECT 1 FROM e2ee_key_wraps`).toHaveLength(0)
  })
})
