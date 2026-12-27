// @vitest-environment node
import path from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

/**
 * 書き戻しのバッチ（#297 段階 3。design D6）を実 DB で確かめるテスト。
 *
 * 書き戻しは DB 全体の行を書き換えるので、ほかのテストのファイルと同時に流れても干渉しないよう、
 * このテスト専用の DB を作ってマイグレーションを当て、終わったら消す。
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db（テスト用の鍵）
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const ENV_NAMES = ["FIELD_ENCRYPTION_KEYS", "FIELD_ENCRYPTION_ACTIVE_KEY", "FIELD_ENCRYPTION_WRITE", "DATABASE_URL"] as const
const savedEnv = Object.fromEntries(ENV_NAMES.map((n) => [n, process.env[n]]))
function restoreEnv(names: readonly string[] = ENV_NAMES) {
  for (const name of names) {
    if (savedEnv[name] === undefined) delete process.env[name]
    else process.env[name] = savedEnv[name]
  }
}

const HOUR_AGO = new Date(Date.now() - 3600_000)

describe.skipIf(!TEST_DB_URL)("書き戻しのバッチ（実 DB）", () => {
  const dbName = `sm_backfill_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

  type Ctx = {
    admin: import("postgres").Sql
    raw: import("postgres").Sql
    db: typeof import("@/infrastructure/db/drizzle/client").db
    schema: typeof import("@/infrastructure/db/drizzle/schema")
    drizzle: typeof import("drizzle-orm")
    backfill: typeof import("../backfill")
    cipher: typeof import("../fieldCipher")
    keyring: typeof import("../keyring")
    email: typeof import("../emailLookup")
    pull: typeof import("@/modules/sync/application/services/SyncPullService").syncPullService
  }
  let ctx: Ctx

  beforeAll(async () => {
    const postgres = (await import("postgres")).default
    const admin = postgres(TEST_DB_URL!, { max: 1, onnotice: () => {} })
    await admin.unsafe(`CREATE DATABASE "${dbName}"`)
    const url = new URL(TEST_DB_URL!)
    url.pathname = `/${dbName}`
    // client.ts はこの値で DB につなぐ（このファイルのモジュールは、ほかのファイルと分かれている）
    process.env.DATABASE_URL = url.toString()
    const raw = postgres(url.toString(), { max: 2, prepare: false, onnotice: () => {} })
    const { drizzle } = await import("drizzle-orm/postgres-js")
    const { migrate } = await import("drizzle-orm/postgres-js/migrator")
    await migrate(drizzle(raw), { migrationsFolder: path.resolve(import.meta.dirname, "../../db/drizzle/migrations") })
    ctx = {
      admin,
      raw,
      db: (await import("@/infrastructure/db/drizzle/client")).db,
      schema: await import("@/infrastructure/db/drizzle/schema"),
      drizzle: await import("drizzle-orm"),
      backfill: await import("../backfill"),
      cipher: await import("../fieldCipher"),
      keyring: await import("../keyring"),
      email: await import("../emailLookup"),
      pull: (await import("@/modules/sync/application/services/SyncPullService")).syncPullService,
    }
  }, 60_000)

  afterAll(async () => {
    restoreEnv()
    await ctx?.raw.end()
    await ctx?.admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
    await ctx?.admin.end()
  })

  beforeEach(async () => {
    restoreEnv(["FIELD_ENCRYPTION_KEYS", "FIELD_ENCRYPTION_ACTIVE_KEY", "FIELD_ENCRYPTION_WRITE"])
    await ctx.raw`TRUNCATE users, groups, items, tags, shopping_lists, list_items, sync_operations, passkeys, otp_events, auth_verifications CASCADE`
  })

  function aad(table: string, column: string) {
    return ctx.cipher.fieldAad(table, column)
  }

  function encrypt(value: string, table: string, column: string) {
    return ctx.cipher.encryptField(value, aad(table, column), ctx.keyring.currentFieldKeyring())
  }

  /** メールが暗号文で、email_hash も入ったユーザー（encrypt の件数に入らない） */
  async function newUser(): Promise<string> {
    const id = crypto.randomUUID()
    const email = `${id}@example.com`
    await ctx.raw`INSERT INTO users (id, email, email_hash) VALUES (${id}, ${encrypt(email, "users", "email")}, ${ctx.email.emailLookupHash(email)})`
    return id
  }

  /** 平文のまま入れた商品（書き戻しの前の行） */
  async function plainItem(user: string, name: string, memo: string | null = null): Promise<string> {
    const id = crypto.randomUUID()
    await ctx.raw`INSERT INTO items (id, name, memo, user_id, updated_at, field_modified_at)
      VALUES (${id}, ${name}, ${memo}, ${user}, ${HOUR_AGO.toISOString()}, ${JSON.stringify({ name: HOUR_AGO.toISOString() })}::jsonb)`
    return id
  }

  async function rawItem(id: string) {
    const [row] = await ctx.raw<{ name: string; memo: string | null; updated_at: Date; field_modified_at: unknown }[]>`
      SELECT name, memo, updated_at, field_modified_at FROM items WHERE id = ${id}`
    return row
  }

  async function appItemName(id: string): Promise<string> {
    const [row] = await ctx.db
      .select({ name: ctx.schema.items.name })
      .from(ctx.schema.items)
      .where(ctx.drizzle.eq(ctx.schema.items.id, id))
    return row.name
  }

  function run(action: import("../backfill").BackfillAction, options?: import("../backfill").BackfillOptions) {
    return ctx.backfill.runBackfill(ctx.db, action, options)
  }

  async function itemsNameStatus() {
    const status = (await run("status")) as import("../backfill").BackfillStatusResult
    return status.columns.find((c) => c.column === "items.name")!
  }

  describe("encrypt", () => {
    it("平文の値を暗号化し、残りの件数を返す（limit 2 で 2 件 → 1 件、1 段だけの暗号化）", async () => {
      const user = await newUser()
      const names = ["牛乳", "卵", "パン"]
      const ids = []
      for (const name of names) ids.push(await plainItem(user, name))

      const first = await run("encrypt", { limit: 2 })
      expect(first).toMatchObject({ action: "encrypt", processed: 2, skipped: 0, remaining: 1 })
      const second = await run("encrypt", { limit: 2 })
      expect(second).toMatchObject({ action: "encrypt", processed: 1, skipped: 0, remaining: 0 })

      for (const [i, id] of ids.entries()) {
        const stored = (await rawItem(id)).name
        expect(ctx.cipher.isEnvelope(stored)).toBe(true)
        // 1 段だけ: 復号すると元の平文（暗号文ではない）
        expect(ctx.cipher.decryptField(stored, aad("items", "name"), ctx.keyring.currentFieldKeyring())).toBe(names[i])
        expect(await appItemName(id)).toBe(names[i])
      }
      // もう一度流しても何も変わらない
      expect(await run("encrypt")).toMatchObject({ processed: 0, remaining: 0 })
    })

    it("NULL のメモは NULL のまま、平文のメモは暗号化する", async () => {
      const user = await newUser()
      const a = await plainItem(user, "牛乳", null)
      const b = await plainItem(user, "卵", "10 個")
      await run("encrypt")
      expect((await rawItem(a)).memo).toBeNull()
      const memo = (await rawItem(b)).memo!
      expect(ctx.cipher.decryptField(memo, aad("items", "memo"), ctx.keyring.currentFieldKeyring())).toBe("10 個")
    })

    it("s1. で始まる平文も暗号化される", async () => {
      const user = await newUser()
      const id = await plainItem(user, "s1.2")
      await run("encrypt")
      expect(ctx.cipher.isEnvelope((await rawItem(id)).name)).toBe(true)
      expect(await appItemName(id)).toBe("s1.2")
      expect((await itemsNameStatus()).plaintext).toBe(0)
    })

    it("消した切り替え FIELD_ENCRYPTION_WRITE が off で残っていても、encrypt は断らずに暗号化する（段階 4）", async () => {
      const user = await newUser()
      const id = await plainItem(user, "牛乳")
      process.env.FIELD_ENCRYPTION_WRITE = "off"
      expect(await run("encrypt")).toMatchObject({ action: "encrypt", remaining: 0 })
      expect((await rawItem(id)).name).toMatch(/^s1\.1\./)
      const [row] = await ctx.db
        .select({ name: ctx.schema.items.name })
        .from(ctx.schema.items)
        .where(ctx.drizzle.eq(ctx.schema.items.id, id))
      expect(row.name).toBe("牛乳")
    })

    it("書き戻しでは更新の時刻を変えず、次の sync.pull にその行は出ない", async () => {
      const user = await newUser()
      const id = await plainItem(user, encrypt("牛乳", "items", "name"))
      // pull は前回の位置から 60 秒さかのぼるので、位置を進めるための新しい行（暗号文）を足しておく
      await ctx.raw`INSERT INTO items (id, name, user_id) VALUES (${crypto.randomUUID()}, ${encrypt("卵", "items", "name")}, ${user})`
      // 段階 4 から平文は pull で読めないので、pull した後に、時刻を変えずに平文へ戻す（書き戻しの前の行）
      const page = await ctx.pull.pull(user, undefined)
      expect(page.changes.items.map((i) => i.id)).toContain(id)
      await ctx.raw`UPDATE items SET name = '牛乳' WHERE id = ${id}`
      const before = await rawItem(id)
      expect(before.name).toBe("牛乳")

      await run("encrypt")
      const after = await rawItem(id)
      expect(after.name).not.toBe("牛乳")
      expect(after.updated_at).toEqual(before.updated_at)
      expect(after.field_modified_at).toEqual(before.field_modified_at)
      const next = await ctx.pull.pull(user, page.nextCursor)
      expect(next.changes.items.map((i) => i.id)).not.toContain(id)
    })

    it("読んだ後にユーザーが書き換えた値は上書きしない", async () => {
      const user = await newUser()
      const id = await plainItem(user, "牛乳")
      const result = await run("encrypt", {
        afterRead: async (row) => {
          if (row.id === id) await ctx.raw`UPDATE items SET name = '豆乳' WHERE id = ${id}`
        },
      })
      expect(result).toMatchObject({ processed: 0, skipped: 1 })
      expect((await rawItem(id)).name).toBe("豆乳")
    })

    it("すべての暗号化する列（ユーザー・グループ・リスト・操作の記録・パスキー）を暗号化する", async () => {
      const user = crypto.randomUUID()
      await ctx.raw`INSERT INTO users (id, email, name, email_hash) VALUES (${user}, ${`${user}@example.com`}, 'はなこ', ${ctx.email.emailLookupHash(`${user}@example.com`)})`
      const group = crypto.randomUUID()
      await ctx.raw`INSERT INTO groups (id, name, invite_code) VALUES (${group}, '家族', ${group.slice(0, 8)})`
      const list = crypto.randomUUID()
      await ctx.raw`INSERT INTO shopping_lists (id, name, location, user_id) VALUES (${list}, '週末', 'スーパー', ${user})`
      await ctx.raw`INSERT INTO list_items (id, list_id, name, memo, user_id) VALUES (${crypto.randomUUID()}, ${list}, '牛乳', 'メモ', ${user})`
      await ctx.raw`INSERT INTO tags (id, name, user_id) VALUES (${crypto.randomUUID()}, '乳製品', ${user})`
      await ctx.raw`INSERT INTO sync_operations (id, user_id, entity, entity_id, operation, payload)
        VALUES (${crypto.randomUUID()}, ${user}, 'item', 'x', 'create', '{"name":"牛乳"}')`

      const result = await run("encrypt", { limit: 1000 })
      expect(result).toMatchObject({ remaining: 0 })
      const status = (await run("status")) as import("../backfill").BackfillStatusResult
      for (const column of status.columns) {
        expect(column.plaintext, column.column).toBe(0)
        expect(column.undecryptable, column.column).toBe(0)
      }
      const [row] = await ctx.db
        .select({ name: ctx.schema.users.name, email: ctx.schema.users.email })
        .from(ctx.schema.users)
        .where(ctx.drizzle.eq(ctx.schema.users.id, user))
      expect(row).toEqual({ name: "はなこ", email: `${user}@example.com` })
    })

    it("平文のセッション・検証・otp_events が暗号文になり、読むと元の値に戻る（#306）", async () => {
      const user = await newUser()
      const ids = await plainAuthRecords(user)
      const result = await run("encrypt", { limit: 1000 })
      expect(result).toMatchObject({ processed: 4, skipped: 0, remaining: 0 })
      for (const value of await rawAuthValues(ids)) expect(value).toMatch(/^s1\.1\./)
      expect(await appAuthValues(ids)).toEqual(AUTH_VALUES)
      // 書き戻しは ip_hash を変えない
      const [event] = await ctx.raw`SELECT ip_hash FROM otp_events WHERE id = ${ids.event}`
      expect(event.ip_hash).toBe("legacy")
    })
  })

  const AUTH_VALUES = ["203.0.113.5", "TestBrowser/1.0", '{"name":"taro@example.com"}', "203.0.113.5"]

  /** 平文の認証の記録（書き戻す前のバックアップやブランチを戻したとき） */
  async function plainAuthRecords(user: string) {
    const ids = { session: crypto.randomUUID(), verification: crypto.randomUUID(), event: crypto.randomUUID() }
    await ctx.raw`INSERT INTO auth_sessions (id, expires_at, token, ip_address, user_agent, user_id)
      VALUES (${ids.session}, now() + interval '1 day', ${ids.session}, ${AUTH_VALUES[0]}, ${AUTH_VALUES[1]}, ${user})`
    await ctx.raw`INSERT INTO auth_verifications (id, identifier, value, expires_at)
      VALUES (${ids.verification}, 'x', ${AUTH_VALUES[2]}, now() + interval '5 minutes')`
    await ctx.raw`INSERT INTO otp_events (id, email_hash, ip, ip_hash, kind)
      VALUES (${ids.event}, 'h', ${AUTH_VALUES[3]}, 'legacy', 'sent')`
    return ids
  }

  type AuthIds = Awaited<ReturnType<typeof plainAuthRecords>>

  async function rawAuthValues(ids: AuthIds): Promise<string[]> {
    const [s] = await ctx.raw`SELECT ip_address, user_agent FROM auth_sessions WHERE id = ${ids.session}`
    const [v] = await ctx.raw`SELECT value FROM auth_verifications WHERE id = ${ids.verification}`
    const [e] = await ctx.raw`SELECT ip FROM otp_events WHERE id = ${ids.event}`
    return [s.ip_address, s.user_agent, v.value, e.ip]
  }

  async function appAuthValues(ids: AuthIds) {
    const { authSessions, authVerifications, otpEvents } = ctx.schema
    const { eq } = ctx.drizzle
    const [s] = await ctx.db.select().from(authSessions).where(eq(authSessions.id, ids.session))
    const [v] = await ctx.db.select().from(authVerifications).where(eq(authVerifications.id, ids.verification))
    const [e] = await ctx.db.select().from(otpEvents).where(eq(otpEvents.id, ids.event))
    return [s.ipAddress, s.userAgent, v.value, e.ip]
  }

  describe("rekey", () => {
    const k1 = "1:dGVzdC1vbmx5LWZpZWxkLWtleS12MS0wMDAwMDAwMDA="
    const k2 = `2:${Buffer.from("test-only-field-key-v2-000000000").toString("base64")}`

    it("古い版の暗号文を有効な版で暗号化し直す", async () => {
      process.env.FIELD_ENCRYPTION_KEYS = k1
      process.env.FIELD_ENCRYPTION_ACTIVE_KEY = "1"
      const user = await newUser()
      const id = await plainItem(user, encrypt("牛乳", "items", "name"))
      expect((await rawItem(id)).name.startsWith("s1.1.")).toBe(true)

      process.env.FIELD_ENCRYPTION_KEYS = `${k1},${k2}`
      process.env.FIELD_ENCRYPTION_ACTIVE_KEY = "2"
      const result = await run("rekey")
      expect(result).toMatchObject({ action: "rekey", remaining: 0 })
      expect((await rawItem(id)).name.startsWith("s1.2.")).toBe(true)
      expect(await appItemName(id)).toBe("牛乳")
      const status = await itemsNameStatus()
      expect(status.versions["1"] ?? 0).toBe(0)
      expect(status.versions["2"]).toBe(1)
    })

    it("鍵の入れ替えは認証の記録の列にも効く（#306）", async () => {
      process.env.FIELD_ENCRYPTION_KEYS = k1
      process.env.FIELD_ENCRYPTION_ACTIVE_KEY = "1"
      const user = await newUser()
      const ids = await plainAuthRecords(user)
      await run("encrypt", { limit: 1000 })
      for (const value of await rawAuthValues(ids)) expect(value).toMatch(/^s1\.1\./)

      process.env.FIELD_ENCRYPTION_KEYS = `${k1},${k2}`
      process.env.FIELD_ENCRYPTION_ACTIVE_KEY = "2"
      let remaining = Infinity
      for (let i = 0; i < 10 && remaining > 0; i++) {
        remaining = ((await run("rekey", { limit: 2 })) as import("../backfill").BackfillRunResult).remaining
      }
      expect(remaining).toBe(0)
      for (const value of await rawAuthValues(ids)) expect(value).toMatch(/^s1\.2\./)
      expect(await appAuthValues(ids)).toEqual(AUTH_VALUES)
    })

    it("rekey は読んだ後にユーザーが書き換えた値を上書きしない", async () => {
      process.env.FIELD_ENCRYPTION_KEYS = k1
      process.env.FIELD_ENCRYPTION_ACTIVE_KEY = "1"
      const user = await newUser()
      const id = await plainItem(user, encrypt("牛乳", "items", "name"))
      process.env.FIELD_ENCRYPTION_KEYS = `${k1},${k2}`
      process.env.FIELD_ENCRYPTION_ACTIVE_KEY = "2"
      const result = await run("rekey", {
        afterRead: async (row) => {
          if (row.id === id) await ctx.raw`UPDATE items SET name = '豆乳' WHERE id = ${id}`
        },
      })
      // ユーザーのメール（版 1）は暗号化し直し、書き換えられた商品だけを飛ばす
      expect(result).toMatchObject({ processed: 1, skipped: 1 })
      expect((await rawItem(id)).name).toBe("豆乳")
    })

    it("鍵の版のない暗号文は飛ばして復号できない件数で返し、ほかの行は進める", async () => {
      const user = await newUser()
      const k9 = Buffer.alloc(32, 9).toString("base64")
      const v9 = ctx.cipher.encryptField(
        "牛乳",
        aad("items", "name"),
        ctx.keyring.resolveFieldKeyring({ FIELD_ENCRYPTION_KEYS: `9:${k9}`, FIELD_ENCRYPTION_ACTIVE_KEY: "9" })
      )
      const bad = await plainItem(user, v9)
      const result = await run("rekey")
      expect(result).toMatchObject({ processed: 0, failed: { undecryptable: 1 }, remaining: 1 })
      expect((await rawItem(bad)).name).toBe(v9)
      expect((await itemsNameStatus()).undecryptable).toBe(1)
    })
  })

  describe("status", () => {
    it("status は件数だけを返し、値は含まない", async () => {
      const user = crypto.randomUUID()
      await ctx.raw`INSERT INTO users (id, email, email_hash) VALUES (${user}, ${`${user}@example.com`}, ${ctx.email.emailLookupHash(`${user}@example.com`)})`
      await plainItem(user, "牛乳")
      await plainItem(user, encrypt("卵", "items", "name"))
      const status = (await run("status")) as import("../backfill").BackfillStatusResult
      const text = JSON.stringify(status)
      expect(text).not.toContain("牛乳")
      expect(text).not.toContain("卵")
      expect(text).not.toContain(user)
      expect(text).not.toContain("s1.1.")
      // email_hash は NOT NULL（段階 4）なので、NULL の件数はいつも 0
      expect(status.emailHashMissing).toBe(0)
      expect(status.columns.find((c) => c.column === "items.name")).toEqual({
        column: "items.name",
        plaintext: 1,
        versions: { "1": 1 },
        undecryptable: 0,
      })
      expect(status.columns.find((c) => c.column === "users.email")).toMatchObject({ plaintext: 1 })
    })

    it("SQL の暗号文の形の判定は isEnvelope と同じ答えになる", async () => {
      const samples = [
        `s1.1.${"A".repeat(37)}`,
        `s1.1.${"A".repeat(38)}`,
        `s1.1.${"A".repeat(37)}é`,
        `s1.0.${"A".repeat(40)}`,
        "s1.2",
        "牛乳",
        encrypt("牛乳", "items", "name"),
      ]
      for (const value of samples) {
        const [row] = await ctx.raw<{ m: boolean }[]>`SELECT ${value}::text ~ ${ctx.cipher.ENVELOPE_SQL_PATTERN} AS m`
        expect(row.m, value).toBe(ctx.cipher.isEnvelope(value))
      }
    })
  })

  it("schema の暗号化する列をすべて対象にする", () => {
    expect(ctx.backfill.backfillTargets().map((t) => `${t.table}.${t.column}`)).toEqual([
      "auth_record_views.ip",
      "auth_record_views.reason",
      "auth_sessions.ip_address",
      "auth_sessions.user_agent",
      "auth_verifications.value",
      "email_changes.ip",
      "group_email_invites.email",
      "groups.name",
      "items.memo",
      "items.name",
      "list_items.memo",
      "list_items.name",
      "login_events.ip",
      "login_events.user_agent",
      "mcp_tokens.name",
      "mcp_tokens.wrapped_data_key",
      "otp_events.ip",
      "passkeys.name",
      "push_subscriptions.auth",
      "push_subscriptions.endpoint",
      "push_subscriptions.p256dh",
      "shopping_lists.location",
      "shopping_lists.name",
      "sync_operations.payload",
      "tags.name",
      "users.email",
      "users.name",
    ])
  })
})
