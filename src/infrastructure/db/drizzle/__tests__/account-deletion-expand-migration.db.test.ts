// @vitest-environment node
import { readFileSync } from "node:fs"
import path from "node:path"
import postgres from "postgres"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

/**
 * 退会の申し込みの表と、退会した人の記録を残す列を足すマイグレーション（#360 の 1.1）を、実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 * このテスト専用の DB に 0016 の手前まで当て、今の行を入れてから 0016 を当てる。終わったら DB を消す
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const MIGRATIONS_DIR = path.resolve(__dirname, "../migrations")
const TARGET_TAG = "0016_360_account_deletion_expand"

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

it("足すだけのマイグレーションで、消す・変える文がない（user_id の NOT NULL だけを外す）", () => {
  let rest = readMigration(TARGET_TAG)
  for (const table of ["login_events", "auth_record_views"]) {
    const dropNotNull = `ALTER TABLE "${table}" ALTER COLUMN "user_id" DROP NOT NULL;`
    expect(rest).toContain(dropNotNull)
    rest = rest.replace(dropNotNull, "")
  }
  expect(rest).not.toMatch(/\b(DROP|DELETE FROM|TRUNCATE|RENAME|ALTER COLUMN|UPDATE "|INSERT)\b/i)
  // 今ある表に足す列は、NULL を許し、既定値がない（古いコードの INSERT が通り、行も書き換わらない）
  expect(rest.match(/ADD COLUMN [^;]+;/g)).toEqual(['ADD COLUMN "email_hash" text;', 'ADD COLUMN "email_hash" text;'])
})

describe.skipIf(!TEST_DB_URL)("退会のためのマイグレーション（実 DB）", () => {
  const dbName = `sm_360_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  let admin: postgres.Sql
  let sql: postgres.Sql

  /** 今の本番のコードと同じ列だけの INSERT（email_hash を知らない） */
  const oldLogin = (id: string, userId: string | null) =>
    sql`INSERT INTO login_events (id, user_id, method, ip, user_agent, created_at)
      VALUES (${id}, ${userId}, 'email-otp', 'x', 'x', now())`
  const oldView = (id: string, userId: string | null) =>
    sql`INSERT INTO auth_record_views (id, user_id, reason, ip, created_at) VALUES (${id}, ${userId}, 'x', 'x', now())`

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
      await oldLogin(`old-${id}`, id)
      await oldView(`old-${id}`, id)
    }
    await expect(oldLogin("pre", null)).rejects.toThrow(/not-null/)
    await applyMigration(sql, TARGET_TAG)
  })

  afterAll(async () => {
    await sql?.end()
    await admin?.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
    await admin?.end()
  })

  it("前からある行は変わらず、email_hash を知らない古いコードも、書いて利用者の ID で読める", async () => {
    await oldLogin("new-stay", "stay")
    await oldView("new-stay", "stay")
    const logins = await sql`SELECT id, email_hash FROM login_events WHERE user_id = 'stay' ORDER BY id`
    const views = await sql`SELECT id, email_hash FROM auth_record_views WHERE user_id = 'stay' ORDER BY id`
    const expected = [
      { id: "new-stay", email_hash: null },
      { id: "old-stay", email_hash: null },
    ]
    expect([...logins]).toEqual(expected)
    expect([...views]).toEqual(expected)
  })

  it("どちらの表も、利用者の ID と HMAC の両方がある行と、どちらもない行は断る", async () => {
    await expect(oldLogin("none", null)).rejects.toThrow(/login_events_subject_check/)
    await expect(oldView("none", null)).rejects.toThrow(/auth_record_views_subject_check/)
    await expect(sql`UPDATE login_events SET email_hash = 'h' WHERE id = 'old-stay'`).rejects.toThrow(
      /login_events_subject_check/
    )
    await expect(sql`UPDATE auth_record_views SET email_hash = 'h' WHERE id = 'old-stay'`).rejects.toThrow(
      /auth_record_views_subject_check/
    )
  })

  it("利用者を消すと申し込みと ID の付いた記録は消え、HMAC に替えた記録だけが残る", async () => {
    await oldLogin("detached", "leave")
    await sql`UPDATE login_events SET user_id = NULL, email_hash = 'h-leave' WHERE id = 'detached'`
    for (const id of ["stay", "leave"]) {
      await sql`INSERT INTO account_deletions (user_id, requested_at, execute_after, group_choices, warned_group_ids, environment)
        VALUES (${id}, now(), now() + interval '7 days', '[]', '{}', 'local')`
    }
    await sql`DELETE FROM users WHERE id = 'leave'`
    expect([...(await sql`SELECT user_id FROM account_deletions`)]).toEqual([{ user_id: "stay" }])
    expect([...(await sql`SELECT id, user_id FROM login_events WHERE id IN ('old-leave', 'detached')`)]).toEqual([
      { id: "detached", user_id: null },
    ])
    expect(await sql`SELECT 1 FROM auth_record_views WHERE id = 'old-leave'`).toHaveLength(0)
    expect(await sql`SELECT 1 FROM login_events WHERE user_id = 'stay'`).not.toHaveLength(0)
  })

  it("申し込みは 1 人に 1 つだけ", async () => {
    const request = () =>
      sql`INSERT INTO account_deletions (user_id, requested_at, execute_after, group_choices, warned_group_ids, environment)
        VALUES ('one', now(), now(), '[]', '{}', 'local')`
    await sql`INSERT INTO users (id, email, email_hash) VALUES ('one', 'x', 'h-one')`
    await request()
    await expect(request()).rejects.toThrow(/account_deletions_pkey/)
  })
})
