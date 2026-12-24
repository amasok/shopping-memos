// @vitest-environment node
import { readFileSync } from "node:fs"
import path from "node:path"
import postgres from "postgres"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

/**
 * migration 0015（#300 の 1.3）を壊しにいく: ロックで待たされたとき・今の行の書き換え・制約の境界
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const MIGRATIONS_DIR = path.resolve(__dirname, "../migrations")
const TARGET_TAG = "0015_300_group_e2ee_expand"

async function applyMigration(sql: postgres.Sql, tag: string) {
  await sql.begin(async (tx) => {
    const text = readFileSync(path.join(MIGRATIONS_DIR, `${tag}.sql`), "utf8")
    for (const statement of text.split("--> statement-breakpoint")) {
      if (statement.trim()) await tx.unsafe(statement)
    }
  })
}

describe.skipIf(!TEST_DB_URL)("migration 0015 への攻撃（実 DB）", () => {
  const dbName = `sm_300a_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  let admin: postgres.Sql
  let sql: postgres.Sql
  let other: postgres.Sql

  beforeAll(async () => {
    admin = postgres(TEST_DB_URL!, { max: 1, onnotice: () => {} })
    await admin.unsafe(`CREATE DATABASE "${dbName}"`)
    const url = new URL(TEST_DB_URL!)
    url.pathname = `/${dbName}`
    sql = postgres(url.toString(), { max: 1, onnotice: () => {} })
    other = postgres(url.toString(), { max: 1, onnotice: () => {} })
    const journal: { entries: Array<{ idx: number; tag: string }> } = JSON.parse(
      readFileSync(path.join(MIGRATIONS_DIR, "meta/_journal.json"), "utf8")
    )
    const target = journal.entries.find((e) => e.tag === TARGET_TAG)!
    for (const entry of journal.entries.filter((e) => e.idx < target.idx)) await applyMigration(sql, entry.tag)
    await sql`INSERT INTO users (id, email, email_hash) VALUES ('owner', 'x', 'h-owner'), ('member', 'x', 'h-member')`
    await sql`INSERT INTO groups (id, name, invite_code) VALUES ('old', 'x', 'OLD')`
    await sql`INSERT INTO e2ee_key_sets (user_id) VALUES ('owner')`
  })

  afterAll(async () => {
    await sql?.end()
    await other?.end()
    await admin?.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
    await admin?.end()
  })

  const columnsOf = async (table: string) =>
    (await sql`SELECT column_name FROM information_schema.columns WHERE table_name = ${table}`).map((r) => r.column_name)

  it("長いトランザクションが groups を使っていれば、待ち続けずに失敗し、何も残らない。流し直せば当たる", async () => {
    let release!: () => void
    let locked!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const ready = new Promise<void>((resolve) => (locked = resolve))
    const holder = other.begin(async (tx) => {
      await tx`SELECT * FROM groups`
      locked()
      await held
    })
    await ready
    // 待ち続ける実装でも、テストが固まらないようにロックを離す（そのときは当たってしまい、下の期待で落ちる）
    // eslint-disable-next-line no-restricted-syntax -- 固まったときだけ動く期限。通るときは待たない
    const giveUp = setTimeout(() => release(), 10_000)
    try {
      await expect(applyMigration(sql, TARGET_TAG)).rejects.toThrow(/lock timeout/)
    } finally {
      clearTimeout(giveUp)
      release()
      await holder
    }
    expect(await columnsOf("groups")).not.toContain("current_key_id")
    expect(await columnsOf("e2ee_group_keys")).toEqual([])
    await expect(
      sql`INSERT INTO otp_events (id, email_hash, ip, ip_hash, kind) VALUES ('n', 'h', 'x', 'x', 'group_invite_sent')`
    ).rejects.toThrow(/otp_events_kind_check/)

    await applyMigration(sql, TARGET_TAG)
    expect(await columnsOf("groups")).toContain("current_key_id")
    // SET LOCAL なので、接続には残らない
    expect((await sql`SHOW lock_timeout`)[0].lock_timeout).toBe("0")
  })

  it("古いコードの UPDATE と DELETE は、前からある行にそのまま当たる", async () => {
    await sql`UPDATE groups SET name = 'y', updated_at = now() WHERE id = 'old'`
    await sql`UPDATE e2ee_key_sets SET generation = 2 WHERE user_id = 'owner'`
    await sql`INSERT INTO group_members (id, group_id, user_id, role) VALUES ('m', 'old', 'owner', 'owner')`
    await sql`INSERT INTO groups (id, name, invite_code) VALUES ('gone', 'x', 'GONE')`
    await sql`DELETE FROM groups WHERE id = 'gone'`
    expect(await sql`SELECT name, migrated_at FROM groups`).toEqual([{ name: "y", migrated_at: null }])
  })

  it("新しい表の必須の列は、NULL を入れられない", async () => {
    const inserts = [
      sql`INSERT INTO e2ee_group_keys (id, group_id, version, access_hash) VALUES ('n1', 'g', 1, NULL)`,
      sql`INSERT INTO e2ee_identity_keys (user_id, generation, public_key, wrapped_private_key, proof_hash)
        VALUES ('owner', 1, 'p', 'w', NULL)`,
      sql`INSERT INTO group_email_invites (id, group_id, email_hash, email, created_by) VALUES ('n2', 'old', 'h', 'x', 'owner')`,
      sql`INSERT INTO group_qr_invites (id, group_id, lookup_hash, key_id, wrapped, created_by)
        VALUES ('n3', 'old', 'h', 'k', 'w', 'owner')`,
    ]
    for (const insert of inserts) await expect(insert).rejects.toThrow(/not-null/)
  })

  it("無いグループ・鍵・利用者を指す招待・申し込み・包みは入らない", async () => {
    await expect(
      sql`INSERT INTO e2ee_group_key_wraps (key_id, user_id, sealed, member_proof) VALUES ('nokey', 'owner', 's', 'p')`
    ).rejects.toThrow(/foreign key/)
    await expect(
      sql`INSERT INTO group_qr_invites (id, group_id, lookup_hash, key_id, wrapped, created_by, expires_at)
        VALUES ('f1', 'old', 'l', 'nokey', 'w', 'owner', now())`
    ).rejects.toThrow(/foreign key/)
    for (const [group, user] of [["nogroup", "owner"], ["old", "nobody"]]) {
      await expect(
        sql`INSERT INTO group_join_requests (group_id, user_id, kind, public_key) VALUES (${group}, ${user}, 'join', 'p')`
      ).rejects.toThrow(/foreign key/)
    }
  })

  it("申し込みは 1 グループ 1 人 1 件。種類は大文字・空文字を断る", async () => {
    const request = (kind: string) =>
      sql`INSERT INTO group_join_requests (group_id, user_id, kind, public_key) VALUES ('old', 'member', ${kind}, 'p')`
    for (const kind of ["JOIN", "", "rekey "]) await expect(request(kind)).rejects.toThrow(/group_join_requests_kind_check/)
    await request("rekey")
    await expect(request("join")).rejects.toThrow(/group_join_requests_group_id_user_id_pk/)
  })

  it("招待のアドレスはグループごとに 1 件、QR の照合の値は全体で 1 件", async () => {
    await sql`INSERT INTO groups (id, name, invite_code) VALUES ('second', 'x', 'SECOND')`
    const invite = (id: string, group: string) =>
      sql`INSERT INTO group_email_invites (id, group_id, email_hash, email, created_by, expires_at)
        VALUES (${id}, ${group}, 'same', 'x', 'owner', now())`
    await invite("i1", "old")
    await invite("i2", "second")
    await expect(invite("i3", "old")).rejects.toThrow(/group_email_invites_group_email_idx/)

    await sql`INSERT INTO e2ee_group_keys (id, group_id, version, access_hash) VALUES ('k', 'old', 1, 'h')`
    const qr = (id: string, group: string) =>
      sql`INSERT INTO group_qr_invites (id, group_id, lookup_hash, key_id, wrapped, created_by, expires_at)
        VALUES (${id}, ${group}, 'same', 'k', 'w', 'owner', now())`
    await qr("q1", "old")
    await expect(qr("q2", "second")).rejects.toThrow(/group_qr_invites_lookup_idx/)
  })

  it("利用者を消すと、本人の招待・申し込み・QR は残らない", async () => {
    await sql`DELETE FROM users WHERE id IN ('owner', 'member')`
    for (const table of ["group_email_invites", "group_join_requests", "group_qr_invites"]) {
      expect(await sql`SELECT 1 FROM ${sql(table)}`).toHaveLength(0)
    }
    expect(await sql`SELECT 1 FROM e2ee_group_keys WHERE id = 'k'`).toHaveLength(1)
  })
})
