// @vitest-environment node
import { readFileSync } from "node:fs"
import path from "node:path"
import postgres from "postgres"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

/**
 * グループの E2EE の表と列、otp_events の kind を足すマイグレーション（#300 の 1.3）を、実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 * このテスト専用の DB に 0015 の手前まで当て、今の行を入れてから 0015 を当てる。終わったら DB を消す
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const MIGRATIONS_DIR = path.resolve(__dirname, "../migrations")
const TARGET_TAG = "0015_300_group_e2ee_expand"
const OLD_KINDS = [
  "sent", "attempted", "locked", "unlocked", "notified", "alerted", "passkey_registered", "passkey_notified",
]
const NEW_KINDS = ["group_invite_requested", "group_invite_sent"]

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

it("足すだけのマイグレーションで、消す・変える文がない（広げる kind の制約だけを作り直す）", () => {
  const rest = readMigration(TARGET_TAG).replace('ALTER TABLE "otp_events" DROP CONSTRAINT "otp_events_kind_check";', "")
  expect(rest).not.toMatch(/\b(DROP|DELETE FROM|TRUNCATE|RENAME|ALTER COLUMN|UPDATE "|INSERT)\b/i)
  // 今ある表に足す列は、どれも NULL を許し、既定値がない（古いコードの INSERT が通り、行も書き換わらない）
  const added = rest.match(/ADD COLUMN [^;]+;/g)
  expect(added).toHaveLength(5)
  for (const column of added!) expect(column).toMatch(/^ADD COLUMN "\w+" (text|timestamp);$/)
})

describe.skipIf(!TEST_DB_URL)("グループの E2EE の表を足すマイグレーション（実 DB）", () => {
  const dbName = `sm_300_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  let admin: postgres.Sql
  let sql: postgres.Sql

  const insertEvent = (id: string, kind: string, hash: string | null = kind === "alerted" ? null : "h") =>
    sql`INSERT INTO otp_events (id, email_hash, ip, ip_hash, kind) VALUES (${id}, ${hash}, 'x', 'x', ${kind})`
  const insertKey = (id: string, groupId: string, version: number, createdBy = "owner") =>
    sql`INSERT INTO e2ee_group_keys (id, group_id, version, access_hash, created_by)
      VALUES (${id}, ${groupId}, ${version}, 'h', ${createdBy})`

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
    for (const id of ["owner", "member"]) {
      await sql`INSERT INTO users (id, email, email_hash) VALUES (${id}, 'x', ${`h-${id}`})`
    }
    await sql`INSERT INTO groups (id, name, invite_code) VALUES ('old', 'x', 'OLD')`
    await sql`INSERT INTO e2ee_key_sets (user_id) VALUES ('owner')`
    for (const kind of OLD_KINDS) await insertEvent(`old-${kind}`, kind)
    await expect(insertEvent("pre", NEW_KINDS[0])).rejects.toThrow(/otp_events_kind_check/)
    await applyMigration(sql, TARGET_TAG)
  })

  afterAll(async () => {
    await sql?.end()
    await admin?.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
    await admin?.end()
  })

  it("前からあるグループは平文のまま。新しい列を知らない古いコードも、グループと鍵の組を作れる", async () => {
    await sql`INSERT INTO groups (id, name, invite_code) VALUES ('new', 'x', 'NEW')`
    await sql`INSERT INTO e2ee_key_sets (user_id) VALUES ('member')`
    const groups = await sql`SELECT current_key_id, encryption_started_at, migrated_at, rotation_needed_at FROM groups`
    expect(groups).toHaveLength(2)
    for (const group of groups) expect(Object.values(group)).toEqual([null, null, null, null])
    const keySets = await sql`SELECT group_encrypted_at FROM e2ee_key_sets`
    expect(keySets.map((row) => row.group_encrypted_at)).toEqual([null, null])
  })

  it("otp_events は、今までの kind も新しい 2 つも入り、知らない値と email_hash のない値は断る", async () => {
    for (const kind of [...OLD_KINDS, ...NEW_KINDS]) await insertEvent(`again-${kind}`, kind)
    expect(await sql`SELECT 1 FROM otp_events`).toHaveLength(OLD_KINDS.length * 2 + NEW_KINDS.length)
    await expect(insertEvent("bad", "group_invite")).rejects.toThrow(/otp_events_kind_check/)
    for (const kind of NEW_KINDS) {
      await expect(insertEvent("nohash", kind, null)).rejects.toThrow(/otp_events_email_hash_check/)
    }
  })

  it("同じグループの同じ版の鍵は 1 つだけ", async () => {
    await insertKey("k1", "g-version", 1)
    await expect(insertKey("k2", "g-version", 1)).rejects.toThrow(/e2ee_group_keys_group_version_idx/)
    await insertKey("k2", "g-version", 2)
  })

  it("包みは sealed か self のどちらかが必ずあり、鍵と利用者の組に 1 つ", async () => {
    await insertKey("kw", "g-wrap", 1)
    const insertWrap = (sealed: string | null, self: string | null) =>
      sql`INSERT INTO e2ee_group_key_wraps (key_id, user_id, sealed, self_wrapped, member_proof)
        VALUES ('kw', 'owner', ${sealed}, ${self}, 'p')`
    await expect(insertWrap(null, null)).rejects.toThrow(/e2ee_group_key_wraps_wrap_check/)
    await insertWrap("g1.x", null)
    await expect(insertWrap(null, "w1.x")).rejects.toThrow(/e2ee_group_key_wraps_key_id_user_id_pk/)
  })

  it("申し込みの種類は join と rekey だけ", async () => {
    const request = (kind: string) =>
      sql`INSERT INTO group_join_requests (group_id, user_id, kind, public_key) VALUES ('old', 'member', ${kind}, 'p')`
    await expect(request("invite")).rejects.toThrow(/group_join_requests_kind_check/)
    await request("join")
  })

  it("グループを消すと招待と申し込みは消えるが、鍵と包みは残る（残った行を読むため）", async () => {
    await sql`INSERT INTO groups (id, name, invite_code) VALUES ('gone', 'x', 'GONE')`
    await insertKey("kg", "gone", 1)
    await sql`INSERT INTO e2ee_group_key_wraps (key_id, user_id, self_wrapped, member_proof) VALUES ('kg', 'member', 'w1.x', 'p')`
    await sql`INSERT INTO group_qr_invites (id, group_id, lookup_hash, key_id, wrapped, created_by, expires_at)
      VALUES ('q', 'gone', 'h', 'kg', 'w1.x', 'owner', now())`
    await sql`INSERT INTO group_email_invites (id, group_id, email_hash, email, created_by, expires_at)
      VALUES ('e', 'gone', 'h', 'x', 'owner', now())`
    await sql`INSERT INTO group_join_requests (group_id, user_id, kind, public_key) VALUES ('gone', 'member', 'rekey', 'p')`
    await sql`DELETE FROM groups WHERE id = 'gone'`
    expect(await sql`SELECT 1 FROM group_qr_invites`).toHaveLength(0)
    expect(await sql`SELECT 1 FROM group_email_invites`).toHaveLength(0)
    expect(await sql`SELECT 1 FROM group_join_requests WHERE group_id = 'gone'`).toHaveLength(0)
    expect(await sql`SELECT 1 FROM e2ee_group_keys WHERE id = 'kg'`).toHaveLength(1)
    expect(await sql`SELECT 1 FROM e2ee_group_key_wraps WHERE key_id = 'kg'`).toHaveLength(1)
  })

  it("鍵を作った利用者を消しても、ほかのメンバーの鍵と包みは残る", async () => {
    await sql`INSERT INTO users (id, email, email_hash) VALUES ('creator', 'x', 'h-creator')`
    await insertKey("kc", "g-creator", 1, "creator")
    for (const user of ["creator", "member"]) {
      await sql`INSERT INTO e2ee_group_key_wraps (key_id, user_id, self_wrapped, member_proof) VALUES ('kc', ${user}, 'w1.x', 'p')`
    }
    await sql`INSERT INTO e2ee_identity_keys (user_id, generation, public_key, wrapped_private_key, proof_hash)
      VALUES ('creator', 1, 'p', 'w1.x', 'h')`
    await sql`DELETE FROM users WHERE id = 'creator'`
    expect(await sql`SELECT created_by FROM e2ee_group_keys WHERE id = 'kc'`).toEqual([{ created_by: null }])
    expect(await sql`SELECT user_id FROM e2ee_group_key_wraps WHERE key_id = 'kc'`).toEqual([{ user_id: "member" }])
    expect(await sql`SELECT 1 FROM e2ee_identity_keys`).toHaveLength(0)
  })
})
