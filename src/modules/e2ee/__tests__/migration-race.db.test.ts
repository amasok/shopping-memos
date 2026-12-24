// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { waitUntilBlocked } from "@/test/dbRace"
import { createE2eeFixture, e1, rolledBack } from "@/test/e2eeDb"
import { MigrationService } from "../application/services/MigrationService"
import { DrizzleKeySetRepository, createDailyWrapPurge, lockKeySetForWrite } from "../infrastructure/DrizzleKeySetRepository"
import { readE2eeStatus } from "../infrastructure/e2eeStatus"

/**
 * 移行済みの判定と書き込みの競合・期限を過ぎた包みの掃除・status の件数（#299）を、複数の接続の実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const DAY = 24 * 60 * 60 * 1000

describe.skipIf(!TEST_DB_URL)("移行済みの判定・包みの掃除・status（実 DB、複数の接続）", () => {
  let client: import("postgres").Sql
  let db: import("@/infrastructure/db/drizzle/client").DrizzleDB
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let eq: typeof import("drizzle-orm").eq
  let service: MigrationService
  let pushService: typeof import("@/modules/sync/application/services/SyncPushService").syncPushService
  let fixture: ReturnType<typeof createE2eeFixture>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    const postgres = (await import("postgres")).default
    schema = await import("@/infrastructure/db/drizzle/schema")
    eq = (await import("drizzle-orm")).eq
    client = postgres(TEST_DB_URL!, { max: 10, prepare: false, onnotice: () => {} })
    db = (await import("drizzle-orm/postgres-js")).drizzle(client, { schema })
    pushService = (await import("@/modules/sync/application/services/SyncPushService")).syncPushService
    service = new MigrationService({ repository: new DrizzleKeySetRepository(db) })
    fixture = createE2eeFixture(db)
  })

  afterAll(async () => {
    await fixture?.cleanup()
    await client?.end()
  })

  const migratedAt = async (userId: string) =>
    (await db.select().from(schema.e2eeKeySets).where(eq(schema.e2eeKeySets.userId, userId)))[0].migratedAt

  it("移行済みの判定と同時に届いた平文は残らない", async () => {
    const outcomes = new Set<string>()
    for (let i = 0; i < 20; i++) {
      const user = await fixture.user("encrypting")
      const operation = { opId: crypto.randomUUID(), entity: "item" as const, entityId: crypto.randomUUID(), type: "create" as const }
      const push = () => pushService.push(user, [{ ...operation, patch: { name: "牛乳" }, clientTime: new Date().toISOString() }], 3)
      const [completed, pushed] = await Promise.allSettled([service.complete(user), push()])
      const pushResult = pushed.status === "fulfilled" ? pushed.value.results[0] : undefined
      if (completed.status === "fulfilled") {
        expect(pushResult).toMatchObject({ status: "rejected", reason: "E2EE_PLAINTEXT_REJECTED" })
        outcomes.add("complete")
      } else {
        expect(completed.reason).toMatchObject({ code: "E2EE_MIGRATION_INCOMPLETE" })
        expect(pushResult).toMatchObject({ status: "applied" })
        expect(await migratedAt(user)).toBeNull()
        outcomes.add("push")
      }
    }
    expect(outcomes.size).toBeGreaterThan(0)
  })

  it("鍵の組の行がないときに始まった平文の書き込みが終わるまで、移行済みの判定は待つ", async () => {
    const user = await fixture.user()
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    let started = () => {}
    const locked = new Promise<void>((resolve) => (started = resolve))
    const write = db.transaction(async (tx) => {
      expect(await lockKeySetForWrite(tx, user)).toBeNull()
      await tx.insert(schema.tags).values({ id: crypto.randomUUID(), name: "食品", userId: user })
      started()
      await held
    })
    await locked
    // 書き込みの途中で、鍵の準備から暗号化の開始まで進む
    await db.insert(schema.e2eeKeySets).values({ userId: user, authKeyHash: "h", encryptionStartedAt: new Date() })
    let settled = false
    const complete = service.complete(user).finally(() => (settled = true))
    const checked = expect(complete).rejects.toMatchObject({ code: "E2EE_MIGRATION_INCOMPLETE" })
    await waitUntilBlocked(complete)
    expect(settled).toBe(false)
    release()
    await write
    await checked
    expect(await migratedAt(user)).toBeNull()
  })

  describe("期限を過ぎた包みの掃除", () => {
    it("論理削除から 30 日たった包みだけを消し、有効な包みは古くても消さない。1 日に 1 回だけ流す", async () => {
      const user = await fixture.user("ready")
      // 掃除は全員の包みが対象なので、ほかのテストの包みに触れない昔の時刻で、ほかから見えないトランザクションの中で確かめる
      const now = new Date("2010-01-01T00:00:00Z")
      const ago = (days: number) => new Date(now.getTime() - days * DAY)
      await rolledBack(db, async (tx) => {
        const insert = async (ref: string, createdAt: Date, deletedAt: Date | null) =>
          tx.insert(schema.e2eeKeyWraps).values({
            id: crypto.randomUUID(), userId: user, kind: "passkey", ref, target: "account", targetVersion: 1, wrapped: "w1.x", createdAt, deletedAt,
          })
        await insert("有効", ago(400), null)
        await insert("29 日前に削除", ago(400), ago(29))
        await insert("31 日前に削除", ago(400), ago(31))
        const refs = async () =>
          (await tx.select().from(schema.e2eeKeyWraps).where(eq(schema.e2eeKeyWraps.userId, user))).map((w) => w.ref).sort()

        const purge = createDailyWrapPurge(tx)
        await purge(now)
        expect(await refs()).toEqual(["29 日前に削除", "有効"])
        await insert("後から", ago(400), ago(40))
        await purge(new Date(now.getTime() + DAY - 1))
        expect(await refs()).toContain("後から")
        await purge(new Date(now.getTime() + DAY))
        expect(await refs()).toEqual(["29 日前に削除", "有効"])
      })
    })
  })

  it("status は E2EE の件数と人数だけを返す", async () => {
    await rolledBack(db, checkStatus)
  })

  async function checkStatus(tx: typeof db) {
    const fixture = createE2eeFixture(tx)
    const before = await readE2eeStatus(tx)
    const [migrated, plain] = [await fixture.user("migrated", 2), await fixture.user()]
    await fixture.user("ready")
    await fixture.user("encrypting")
    await fixture.rows(migrated, null, e1(2))
    const { item } = await fixture.rows(plain, null, "牛乳")
    // グループの行は数えない
    await fixture.rows(plain, await fixture.group(plain), "グループの牛乳")
    const after = await readE2eeStatus(tx)

    const added = (key: "noKeys" | "ready" | "encrypting" | "migrated") => after.users[key] - before.users[key]
    expect([added("noKeys"), added("ready"), added("encrypting"), added("migrated")]).toEqual([1, 1, 1, 1])
    expect(after.columns.map((c) => c.column)).toEqual([
      "items.name", "items.memo", "tags.name", "shopping_lists.name", "shopping_lists.location", "list_items.name", "list_items.memo",
    ])
    after.columns.forEach((column, i) => {
      const expected = ["shopping_lists.location", "list_items.memo"].includes(column.column) ? 0 : 1
      expect(column.encrypted - before.columns[i].encrypted).toBe(expected)
      expect(column.plaintext - before.columns[i].plaintext).toBe(expected)
      expect((column.versions["2"] ?? 0) - (before.columns[i].versions["2"] ?? 0)).toBe(expected)
    })
    for (const secret of ["牛乳", "e1.", item, migrated]) expect(JSON.stringify(after)).not.toContain(secret)

    // 消えたグループの鍵の値は、平文にも個人の鍵の値にも数えない。グループは状態ごとに数える（#300）
    const group = await fixture.group(migrated)
    await tx
      .update(schema.groups)
      .set({ encryptionStartedAt: new Date(), migratedAt: new Date(), rotationNeededAt: new Date() })
      .where(eq(schema.groups.id, group))
    await fixture.rows(migrated, null, `e1.g${"k".repeat(16)}.${"A".repeat(40)}`)
    const later = await readE2eeStatus(tx)
    const [name, nameBefore] = [later.columns[0], after.columns[0]]
    expect(name.groupEncrypted - nameBefore.groupEncrypted).toBe(1)
    expect([name.plaintext, name.encrypted]).toEqual([nameBefore.plaintext, nameBefore.encrypted])
    expect(later.groups).toEqual({
      ...after.groups,
      encrypted: after.groups.encrypted + 1,
      rotationNeeded: after.groups.rotationNeeded + 1,
    })
  }
})
