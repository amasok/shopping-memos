// @vitest-environment node
import { readFileSync } from "node:fs"
import path from "node:path"
import { drizzle } from "drizzle-orm/postgres-js"
import postgres from "postgres"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { resolveAuthEnv } from "@/infrastructure/auth/env"
import { createAuthRouteHandler } from "@/infrastructure/auth/route"
import { createAuth, SEND_OTP_PATH, SIGN_IN_OTP_PATH } from "@/infrastructure/auth/server"
import { OtpEventRepository } from "@/modules/identity/infrastructure/OtpEventRepository"
import * as schema from "../schema"

/**
 * 使っていない Auth.js の 3 つの表を消す migration 0014（#61 A6）を、0013 まで当てた DB に当てて確かめる（実 DB）。
 * 消えるのは 3 つの表だけで、ほかの表の行・列・制約・インデックスは変わらず、ログインも続くこと
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const MIGRATIONS_DIR = path.resolve(__dirname, "../migrations")
const TARGET_TAG = "0014_61_drop_authjs_tables"
const DROPPED = ["accounts", "sessions", "verification_tokens"]
const ORIGIN = "http://localhost:3000"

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
  return rows.map((r) => r.name)
}

/** 消す 3 つの表を除いた、全部の表の行と形（列・制約・インデックス） */
async function snapshotRemaining(sql: postgres.Sql) {
  const names = (await tableNames(sql)).filter((name) => !DROPPED.includes(name))
  const rows: Record<string, string[]> = {}
  for (const name of names) {
    const found = await sql.unsafe<{ row: string }[]>(`SELECT to_jsonb(t)::text AS row FROM "${name}" t ORDER BY 1`)
    rows[name] = found.map((r) => r.row)
  }
  const columns = await sql`SELECT table_name, column_name, data_type, is_nullable, column_default
    FROM information_schema.columns WHERE table_schema = 'public' AND table_name <> ALL(${DROPPED})
    ORDER BY table_name, ordinal_position`
  const constraints = await sql`SELECT conrelid::regclass::text AS "table", conname, pg_get_constraintdef(oid) AS def
    FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND conrelid::regclass::text <> ALL(${DROPPED})
    ORDER BY 1, 2`
  const indexes = await sql`SELECT tablename, indexname, indexdef FROM pg_indexes
    WHERE schemaname = 'public' AND tablename <> ALL(${DROPPED}) ORDER BY 1, 2`
  return { rows, columns: [...columns], constraints: [...constraints], indexes: [...indexes] }
}

describe("migration 0014 の SQL", () => {
  it("ロックの待ちの上限と 3 つの表の DROP だけで、CASCADE も IF EXISTS も付けない", () => {
    const statements = readStatements(TARGET_TAG).map((statement) => statement.replace(/^\s*--.*$/gm, "").trim())
    expect(statements).toEqual(["SET LOCAL lock_timeout = '5s';", ...DROPPED.map((name) => `DROP TABLE "${name}";`)])
  })
})

describe.skipIf(!TEST_DB_URL)("Auth.js の表を消す migration 0014（実 DB）", () => {
  let admin: postgres.Sql
  const opened: { name: string; sql: postgres.Sql }[] = []

  /** テスト専用の DB を作り、0014 の手前まで当てる */
  async function createDbBeforeTarget() {
    const name = `sm_0014_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    await admin.unsafe(`CREATE DATABASE "${name}"`)
    const url = new URL(TEST_DB_URL!)
    url.pathname = `/${name}`
    const sql = postgres(url.toString(), { max: 5, prepare: false, onnotice: () => {} })
    opened.push({ name, sql })
    const journal: Journal = JSON.parse(readFileSync(path.join(MIGRATIONS_DIR, "meta/_journal.json"), "utf8"))
    const target = journal.entries.find((e) => e.tag === TARGET_TAG)
    expect(target, `${TARGET_TAG} が _journal.json にない`).toBeDefined()
    for (const entry of journal.entries.filter((e) => e.idx < target!.idx)) await applyMigration(sql, entry.tag)
    return sql
  }

  /** 前の Google ログインが残した行 */
  async function insertAuthjsRows(sql: postgres.Sql, userId: string) {
    for (const n of [1, 2]) {
      await sql`INSERT INTO accounts (user_id, type, provider, provider_account_id, access_token, refresh_token, id_token)
        VALUES (${userId}, 'oidc', 'google', ${`google-sub-${n}`}, 'dummy-access', 'dummy-refresh', 'dummy-id-token')`
    }
    await sql`INSERT INTO sessions (session_token, user_id, expires) VALUES ('old-session', ${userId}, '2027-01-01')`
    await sql`INSERT INTO verification_tokens (identifier, token, expires) VALUES ('x', 'y', '2027-01-01')`
  }

  beforeAll(() => {
    admin = postgres(TEST_DB_URL!, { max: 1, onnotice: () => {} })
  })

  afterAll(async () => {
    for (const { name, sql } of opened) {
      await sql.end()
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
    }
    await admin?.end()
  })

  it("行のない DB で通り、3 つの表だけが消える", async () => {
    const sql = await createDbBeforeTarget()
    const names = await tableNames(sql)
    expect(names).toEqual(expect.arrayContaining(DROPPED))
    const before = await snapshotRemaining(sql)

    await applyMigration(sql, TARGET_TAG)

    expect(await tableNames(sql)).toEqual(names.filter((name) => !DROPPED.includes(name)))
    expect(await snapshotRemaining(sql)).toEqual(before)
  })

  it("知らない依存（ビューなど）があれば失敗し、どの表も消えない", async () => {
    const sql = await createDbBeforeTarget()
    await sql`INSERT INTO users (id, email, email_hash) VALUES ('u1', 'cipher', 'hash')`
    await insertAuthjsRows(sql, "u1")
    // 最後に消す表に依存を付け、先の 2 つの DROP も取り消されることを見る
    await sql`CREATE VIEW unknown_dependency AS SELECT identifier FROM verification_tokens`

    await expect(applyMigration(sql, TARGET_TAG)).rejects.toMatchObject({ code: "2BP01" })

    expect(await tableNames(sql)).toEqual(expect.arrayContaining([...DROPPED, "unknown_dependency"]))
    expect(await sql`SELECT 1 FROM accounts`).toHaveLength(2)
    expect(await sql`SELECT 1 FROM sessions`).toHaveLength(1)
  })

  describe("3 つの表に行がある DB", () => {
    const env = { ...resolveAuthEnv({}), baseURL: ORIGIN, trustedOrigins: [ORIGIN] }
    const EMAIL = "family@example.com"
    const mails: { to: string; otp: string }[] = []
    let sql: postgres.Sql
    let route: (request: Request) => Promise<Response>
    let user: { id: string; cookie: string }
    let before: Awaited<ReturnType<typeof snapshotRemaining>>
    let after: Awaited<ReturnType<typeof snapshotRemaining>>

    const call = (method: string, pathname: string, { body, cookie }: { body?: unknown; cookie?: string } = {}) =>
      route(
        new Request(`${ORIGIN}/api/auth${pathname}`, {
          method,
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
            "x-real-ip": "203.0.113.5",
            "x-turnstile-token": "ok",
            ...(cookie ? { cookie } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
      )

    async function login(email: string) {
      expect((await call("POST", SEND_OTP_PATH, { body: { email, type: "sign-in" } })).status).toBe(200)
      const otp = mails.findLast((m) => m.to === email)!.otp
      const res = await call("POST", SIGN_IN_OTP_PATH, { body: { email, otp } })
      expect(res.status).toBe(200)
      const cookie = res.headers
        .getSetCookie()
        .map((line) => line.split(";")[0])
        .join("; ")
      return { id: (await res.json()).user.id as string, cookie }
    }

    beforeAll(async () => {
      sql = await createDbBeforeTarget()
      const db = drizzle(sql, { schema })
      const auth = createAuth({
        db,
        env,
        emailSender: {
          async sendOtp({ to, otp }) {
            mails.push({ to, otp })
          },
          async sendNotice() {},
        },
        otpEvents: new OtpEventRepository(db, env.otpEventHmacKey),
        verifyTurnstile: async () => true,
      })
      route = createAuthRouteHandler({
        handle: (r) => auth.handler(r),
        trustedOrigins: () => env.trustedOrigins,
        passkeyEnabled: () => false,
      })

      user = await login(EMAIL)
      await insertAuthjsRows(sql, user.id)
      await sql`INSERT INTO auth_accounts (id, account_id, provider_id, user_id) VALUES ('aa1', ${user.id}, 'credential', ${user.id})`
      await sql`INSERT INTO passkeys (id, public_key, user_id, credential_id, counter, device_type, backed_up)
        VALUES ('p1', 'pk', ${user.id}, 'cred-1', 0, 'multiDevice', true)`
      await sql`INSERT INTO groups (id, name, invite_code) VALUES ('g1', 'cipher', 'A6TEST01')`
      await sql`INSERT INTO group_members (id, group_id, user_id, role) VALUES ('gm1', 'g1', ${user.id}, 'owner')`
      await sql`INSERT INTO items (id, name, user_id, group_id) VALUES ('i1', 'cipher', ${user.id}, 'g1')`

      before = await snapshotRemaining(sql)
      await applyMigration(sql, TARGET_TAG)
      after = await snapshotRemaining(sql)
    })

    it("3 つの表が消える", async () => {
      const names = await tableNames(sql)
      for (const name of DROPPED) expect(names).not.toContain(name)
    })

    it("ほかの表の行・列・制約・インデックスは変わらない", () => {
      for (const name of ["users", "auth_sessions", "auth_accounts", "passkeys", "group_members", "items"]) {
        expect(before.rows[name], name).toHaveLength(1)
      }
      expect(after).toEqual(before)
    })

    it("当てる前のセッションでログインが続き、新しいログインもでき、同じ利用者になる", async () => {
      const res = await call("GET", "/get-session", { cookie: user.cookie })
      expect(res.status).toBe(200)
      expect((await res.json()).user).toMatchObject({ id: user.id, email: EMAIL })
      // 続けてコードを送れるよう、送信の間隔の記録を消す
      await sql`DELETE FROM otp_events`
      expect((await login(EMAIL)).id).toBe(user.id)
    })

    it("利用者を消すと、セッション・アカウント・パスキーも消える", async () => {
      const other = await login("other@example.com")
      await sql`INSERT INTO auth_accounts (id, account_id, provider_id, user_id) VALUES ('aa2', ${other.id}, 'credential', ${other.id})`
      await sql`INSERT INTO passkeys (id, public_key, user_id, credential_id, counter, device_type, backed_up)
        VALUES ('p2', 'pk', ${other.id}, 'cred-2', 0, 'multiDevice', true)`
      await sql`DELETE FROM users WHERE id = ${other.id}`
      for (const table of ["auth_sessions", "auth_accounts", "passkeys"]) {
        expect(await sql.unsafe(`SELECT 1 FROM ${table} WHERE user_id = '${other.id}'`), table).toHaveLength(0)
      }
      expect(await sql`SELECT 1 FROM users WHERE id = ${user.id}`).toHaveLength(1)
    })
  })
})
