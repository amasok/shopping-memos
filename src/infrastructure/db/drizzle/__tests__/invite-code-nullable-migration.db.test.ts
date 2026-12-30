// @vitest-environment node
import { readFileSync } from "node:fs"
import path from "node:path"
import { drizzle } from "drizzle-orm/postgres-js"
import postgres from "postgres"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import * as schema from "../schema"

/**
 * 招待コードの NOT NULL を外すマイグレーション（#438 のリリース A。design.md の D3）
 *
 * 実 DB の分は DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const MIGRATIONS_DIR = path.resolve(__dirname, "../migrations")
const TARGET_TAG = "0026_438_invite_code_nullable_expand"

type Journal = { entries: Array<{ idx: number; tag: string }> }
type Snapshot = { tables: Record<string, { columns: Record<string, unknown> }> }

const readMigration = (tag: string) => readFileSync(path.join(MIGRATIONS_DIR, `${tag}.sql`), "utf8")

/** drizzle の migrator と同じく、`--> statement-breakpoint` で区切って 1 トランザクションで流す */
async function applyMigration(sql: postgres.Sql, tag: string) {
  await sql.begin(async (tx) => {
    for (const statement of readMigration(tag).split("--> statement-breakpoint")) {
      if (statement.trim()) await tx.unsafe(statement)
    }
  })
}

it("残った参照を確かめて NOT NULL を外すだけで、招待コードの列と表は消さない", () => {
  const statements = readMigration(TARGET_TAG)
    .replace(/^--(?!>).*$/gm, "")
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
  expect(statements).toEqual([
    "SET LOCAL lock_timeout = '5s';",
    expect.stringMatching(/^DO \$\$[^]*RAISE EXCEPTION[^]*END \$\$;$/),
    'ALTER TABLE "groups" ALTER COLUMN "invite_code" DROP NOT NULL;',
  ])
})

it("snapshot に招待コードの列と表がない（次の db:generate が DROP を作らない）", () => {
  const snapshot: Snapshot = JSON.parse(readFileSync(path.join(MIGRATIONS_DIR, "meta/0026_snapshot.json"), "utf8"))
  expect(Object.keys(snapshot.tables).filter((name) => name.includes("invite_"))).toEqual([])
  expect(Object.keys(snapshot.tables["public.groups"].columns).filter((name) => name.startsWith("invite"))).toEqual([])
})

describe.skipIf(!TEST_DB_URL)("招待コードの NOT NULL を外すマイグレーション（実 DB）", () => {
  const dbName = `sm_438_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  let admin: postgres.Sql
  let sql: postgres.Sql

  /** リリース A の insert（schema.ts の列だけを並べる） */
  const insertAsReleaseA = (id: string) => drizzle(sql, { schema }).insert(schema.groups).values({ id, name: "家族" })
  /** 前の版の insert（drizzle は、値を渡さない列も default として並べる） */
  const insertAsPrevious = (id: string, code: string) =>
    sql`INSERT INTO groups (id, name, invite_code, invite_enabled, invite_code_expires_at)
      VALUES (${id}, 'x', ${code}, default, now() + interval '7 days')`

  beforeAll(async () => {
    admin = postgres(TEST_DB_URL!, { max: 1, onnotice: () => {} })
    await admin.unsafe(`CREATE DATABASE "${dbName}"`)
    const url = new URL(TEST_DB_URL!)
    url.pathname = `/${dbName}`
    sql = postgres(url.toString(), { max: 1, onnotice: () => {} })
    const journal: Journal = JSON.parse(readFileSync(path.join(MIGRATIONS_DIR, "meta/_journal.json"), "utf8"))
    const target = journal.entries.find((entry) => entry.tag === TARGET_TAG)
    expect(target, `${TARGET_TAG} が _journal.json にない`).toBeDefined()
    for (const entry of journal.entries.filter(({ idx }) => idx < target!.idx)) await applyMigration(sql, entry.tag)
    await insertAsPrevious("before", "BEFORE01")
    // drizzle の insert は、DB のエラーを cause に入れて投げる
    await expect(insertAsReleaseA("too-early")).rejects.toMatchObject({ cause: { code: "23502" } })
    // 招待の行に利用者への参照が残っていれば、何も変えずに止まる（リリース A の退会が失敗するため）
    await sql`INSERT INTO users (id, name, email, email_hash) VALUES ('u1', '花子', 'u1@example.com', 'h1')`
    await sql`INSERT INTO invite_links (id, group_id, token, expires_at, used_by) VALUES ('l1', 'before', 't1', now(), 'u1')`
    await expect(applyMigration(sql, TARGET_TAG)).rejects.toThrow("invite_links.used_by の入った行が 1 件")
    await expect(insertAsReleaseA("blocked")).rejects.toMatchObject({ cause: { code: "23502" } })
    // 参照のない行だけなら通る
    await sql`UPDATE invite_links SET used_by = NULL`
    await applyMigration(sql, TARGET_TAG)
  })

  afterAll(async () => {
    await sql?.end()
    await admin?.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
    await admin?.end()
  })

  it("リリース A の insert は、コードのないグループをいくつでも作れる", async () => {
    await insertAsReleaseA("a1")
    await insertAsReleaseA("a2")
    const rows = await sql`SELECT invite_code FROM groups WHERE id IN ('a1', 'a2')`
    expect(rows.map((row) => row.invite_code)).toEqual([null, null])
  })

  it("前の版の insert もそのまま通り、コードの重なりは今までどおり断る", async () => {
    await insertAsPrevious("p1", "PREVIOUS")
    await expect(insertAsPrevious("p2", "PREVIOUS")).rejects.toMatchObject({ code: "23505" })
  })

  it("前からあるグループのコードと、使わなくなった表は残る", async () => {
    const [before] = await sql`SELECT invite_code, invite_enabled FROM groups WHERE id = 'before'`
    expect(before).toEqual({ invite_code: "BEFORE01", invite_enabled: true })
    expect(await sql`SELECT 1 FROM invite_links`).toHaveLength(1)
    expect(await sql`SELECT 1 FROM invite_code_attempts`).toHaveLength(0)
  })
})
