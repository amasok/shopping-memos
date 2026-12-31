// @vitest-environment node
import { readFileSync } from "node:fs"
import path from "node:path"
import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/postgres-js"
import postgres from "postgres"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import * as schema from "../schema"

/**
 * 使わなくなった招待コードの表 2 つと列 3 つを消す migration 0027（#438 のリリース B。design.md の D3）を、
 * 0026 まで当てた DB に当てて確かめる。作成・名前の変更・退会・同期の処理が、当てた DB で通ることは、
 * ほかの *.db.test.ts（全部の migration を当てた DB で流れる）が確かめる
 *
 * 実 DB の分は DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const MIGRATIONS_DIR = path.resolve(__dirname, "../migrations")
const TARGET_TAG = "0027_438_drop_invite_code_contract"
const DROPPED_TABLES = ["invite_links", "invite_code_attempts"]
const DROPPED_COLUMNS = ["invite_code", "invite_enabled", "invite_code_expires_at"]

type Journal = { entries: Array<{ idx: number; tag: string }> }

const readStatements = (tag: string) =>
  readFileSync(path.join(MIGRATIONS_DIR, `${tag}.sql`), "utf8")
    .split("--> statement-breakpoint")
    .filter((statement) => statement.trim())

/** drizzle の migrator と同じく、`--> statement-breakpoint` で区切って 1 トランザクションで流す */
async function applyMigration(sql: postgres.Sql, tag: string) {
  await sql.begin(async (tx) => {
    for (const statement of readStatements(tag)) await tx.unsafe(statement)
  })
}

async function tableNames(sql: postgres.Sql) {
  const rows = await sql<{ name: string }[]>`
    SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`
  return rows.map((row) => row.name)
}

async function groupColumns(sql: postgres.Sql) {
  const rows = await sql<{ name: string }[]>`
    SELECT column_name AS name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'groups' ORDER BY ordinal_position`
  return rows.map((row) => row.name)
}

/** 消す表と列を除いた、全部の表の行と形（列・制約・インデックス） */
async function snapshotRemaining(sql: postgres.Sql) {
  const names = (await tableNames(sql)).filter((name) => !DROPPED_TABLES.includes(name))
  const rows: Record<string, string[]> = {}
  for (const name of names) {
    const found = await sql.unsafe<{ row: string }[]>(
      `SELECT (to_jsonb(t) - '{${DROPPED_COLUMNS.join(",")}}'::text[])::text AS row FROM "${name}" t ORDER BY 1`
    )
    rows[name] = found.map((row) => row.row)
  }
  const columns = await sql`SELECT table_name, column_name, data_type, is_nullable, column_default
    FROM information_schema.columns WHERE table_schema = 'public' AND table_name <> ALL(${DROPPED_TABLES})
      AND NOT (table_name = 'groups' AND column_name = ANY(${DROPPED_COLUMNS}))
    ORDER BY table_name, ordinal_position`
  const constraints = await sql`SELECT conrelid::regclass::text AS "table", conname, pg_get_constraintdef(oid) AS def
    FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND conrelid::regclass::text <> ALL(${DROPPED_TABLES})
      AND NOT starts_with(conname::text, 'groups_invite_')
    ORDER BY 1, 2`
  const indexes = await sql`SELECT tablename, indexname, indexdef FROM pg_indexes
    WHERE schemaname = 'public' AND tablename <> ALL(${DROPPED_TABLES}) AND NOT starts_with(indexname::text, 'groups_invite_')
    ORDER BY 1, 2`
  return { rows, columns: [...columns], constraints: [...constraints], indexes: [...indexes] }
}

it("ロックの待ちの上限と、表 2 つと列 3 つの DROP だけで、CASCADE も IF EXISTS も付けない", () => {
  const statements = readStatements(TARGET_TAG).map((statement) => statement.replace(/^\s*--.*$/gm, "").trim())
  expect(statements).toEqual([
    "SET LOCAL lock_timeout = '5s';",
    ...DROPPED_TABLES.map((name) => `DROP TABLE "${name}";`),
    ...DROPPED_COLUMNS.map((name) => `ALTER TABLE "groups" DROP COLUMN "${name}";`),
  ])
})

describe.skipIf(!TEST_DB_URL)("招待コードの表と列を消す migration 0027（実 DB）", () => {
  const dbName = `sm_0027_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  let admin: postgres.Sql
  let sql: postgres.Sql
  let namesBefore: string[]
  let columnsBefore: string[]
  let before: Awaited<ReturnType<typeof snapshotRemaining>>

  /** A と B の insert（どちらも schema.ts の列だけを並べる） */
  const insertGroup = (id: string) => drizzle(sql, { schema }).insert(schema.groups).values({ id, name: "家族" })

  beforeAll(async () => {
    admin = postgres(TEST_DB_URL!, { max: 1, onnotice: () => {} })
    await admin.unsafe(`CREATE DATABASE "${dbName}"`)
    const url = new URL(TEST_DB_URL!)
    url.pathname = `/${dbName}`
    sql = postgres(url.toString(), { max: 1, prepare: false, onnotice: () => {} })
    const journal: Journal = JSON.parse(readFileSync(path.join(MIGRATIONS_DIR, "meta/_journal.json"), "utf8"))
    const target = journal.entries.find((entry) => entry.tag === TARGET_TAG)
    expect(target, `${TARGET_TAG} が _journal.json にない`).toBeDefined()
    for (const entry of journal.entries.filter(({ idx }) => idx < target!.idx)) await applyMigration(sql, entry.tag)

    // 前の版が残した行（コードのあるグループ・招待・照合の記録）と、リリース A が作ったグループ
    await sql`INSERT INTO users (id, email, email_hash) VALUES ('u1', 'cipher', 'h1')`
    await sql`INSERT INTO groups (id, name, invite_code) VALUES ('old', 'cipher', 'OLDCODE1')`
    await sql`INSERT INTO group_members (id, group_id, user_id, role) VALUES ('m1', 'old', 'u1', 'owner')`
    await sql`INSERT INTO items (id, name, user_id, group_id) VALUES ('i1', 'cipher', 'u1', 'old')`
    await sql`INSERT INTO invite_links (id, group_id, token, expires_at) VALUES ('l1', 'old', 't1', now())`
    await sql`INSERT INTO invite_code_attempts (id, user_id) VALUES ('a1', 'u1')`
    await insertGroup("release-a")

    namesBefore = await tableNames(sql)
    columnsBefore = await groupColumns(sql)
    before = await snapshotRemaining(sql)

    // 知らない依存（ビューなど）があれば失敗し、先に流れた表の DROP も取り消される
    await sql`CREATE VIEW unknown_dependency AS SELECT invite_code_expires_at FROM groups`
    await expect(applyMigration(sql, TARGET_TAG)).rejects.toMatchObject({ code: "2BP01" })
    await sql`DROP VIEW unknown_dependency`
    expect(await tableNames(sql)).toEqual(namesBefore)
    expect(await groupColumns(sql)).toEqual(columnsBefore)
    expect(await sql`SELECT 1 FROM invite_links`).toHaveLength(1)

    await applyMigration(sql, TARGET_TAG)
  })

  afterAll(async () => {
    await sql?.end()
    await admin?.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
    await admin?.end()
  })

  it("表 2 つと列 3 つだけが消え、ほかの表の行・列・制約・インデックスは変わらない", async () => {
    expect(namesBefore).toEqual(expect.arrayContaining(DROPPED_TABLES))
    expect(columnsBefore).toEqual(expect.arrayContaining(DROPPED_COLUMNS))
    expect(before.rows.groups).toHaveLength(2)
    expect(await tableNames(sql)).toEqual(namesBefore.filter((name) => !DROPPED_TABLES.includes(name)))
    expect(await groupColumns(sql)).toEqual(columnsBefore.filter((name) => !DROPPED_COLUMNS.includes(name)))
    expect(await snapshotRemaining(sql)).toEqual(before)
  })

  it("schema.ts の列だけを並べるグループの作成・読み出し・名前の変更が通る", async () => {
    const db = drizzle(sql, { schema })
    await insertGroup("release-b")
    await db.update(schema.groups).set({ name: "実家" }).where(eq(schema.groups.id, "release-b"))
    const [group] = await db.select().from(schema.groups).where(eq(schema.groups.id, "release-b"))
    expect(group).toMatchObject({ id: "release-b", name: "実家" })
  })

  it("グループと利用者の行を消せる（消した表の外部キーが残っていない）", async () => {
    await sql`INSERT INTO users (id, email, email_hash) VALUES ('u2', 'cipher', 'h2')`
    await insertGroup("gone")
    await sql`INSERT INTO group_members (id, group_id, user_id, role) VALUES ('m2', 'gone', 'u2', 'owner')`
    await sql`DELETE FROM groups WHERE id = 'gone'`
    await sql`DELETE FROM users WHERE id = 'u2'`
    expect(await sql`SELECT 1 FROM group_members WHERE id = 'm2'`).toHaveLength(0)
  })
})
