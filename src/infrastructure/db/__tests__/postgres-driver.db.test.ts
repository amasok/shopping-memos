// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { withEmailHash } from "@/test/userRows"

/**
 * DB ドライバー（postgres.js）と drizzle-orm の組み合わせを、実 DB で確かめるテスト。
 * postgres 4 から、パラメーターの型を JS の値から推し量らなくなった（infer: false が既定）ため、
 * Date・boolean・数値のパラメーター、時刻の読み戻し、トランザクションの commit / rollback を見る（#130）
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

describe.skipIf(!TEST_DB_URL)("DB ドライバー（実 DB）", () => {
  const run = Math.random().toString(36).slice(2, 10)
  const id = (name: string) => `drv-${run}-${name}`
  const verifiedAt = new Date("2026-03-04T05:06:07.890Z")

  type Ctx = {
    db: typeof import("@/infrastructure/db/drizzle/client").db
    schema: typeof import("@/infrastructure/db/drizzle/schema")
    drizzle: typeof import("drizzle-orm")
  }
  let ctx: Ctx

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    ctx = {
      db: (await import("@/infrastructure/db/drizzle/client")).db,
      schema: await import("@/infrastructure/db/drizzle/schema"),
      drizzle: await import("drizzle-orm"),
    }
  })

  afterAll(async () => {
    if (!ctx) return
    const { db, schema, drizzle } = ctx
    await db.delete(schema.users).where(drizzle.like(schema.users.id, `drv-${run}-%`))
  })

  /** Date・boolean の列を持つユーザーを入れる */
  async function insertVerifiedUser(userId: string) {
    const { db, schema } = ctx
    await db.insert(schema.users).values(withEmailHash({
      id: userId,
      email: `${userId}@example.test`,
      emailVerified: verifiedAt,
      emailVerifiedFlag: true,
    }))
  }

  it("Date・boolean のパラメーターを書いて、同じ値で読み戻せる", async () => {
    const { db, schema, drizzle } = ctx
    const userId = id("roundtrip")
    await insertVerifiedUser(userId)

    const [row] = await db.select().from(schema.users).where(drizzle.eq(schema.users.id, userId))
    expect(row.emailVerified).toBeInstanceOf(Date)
    expect(row.emailVerified?.toISOString()).toBe(verifiedAt.toISOString())
    expect(row.emailVerifiedFlag).toBe(true)
    expect(row.createdAt).toBeInstanceOf(Date)
  })

  it("Date を条件に使った比較が、ミリ秒の境目で正しく効く", async () => {
    const { db, schema, drizzle } = ctx
    const userId = id("compare")
    await insertVerifiedUser(userId)
    const select = (cond: ReturnType<typeof drizzle.gt>) =>
      db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(drizzle.and(drizzle.eq(schema.users.id, userId), cond))

    const before = new Date(verifiedAt.getTime() - 1)
    const after = new Date(verifiedAt.getTime() + 1)
    expect(await select(drizzle.gt(schema.users.emailVerified, before))).toHaveLength(1)
    expect(await select(drizzle.gt(schema.users.emailVerified, verifiedAt))).toHaveLength(0)
    expect(await select(drizzle.gte(schema.users.emailVerified, verifiedAt))).toHaveLength(1)
    expect(await select(drizzle.lt(schema.users.emailVerified, after))).toHaveLength(1)
    expect(await select(drizzle.eq(schema.users.emailVerifiedFlag, true))).toHaveLength(1)
  })

  it("生の SQL に文字列・数値・boolean のパラメーターを渡せる", async () => {
    const { db, drizzle } = ctx
    const rows = (await db.execute(
      drizzle.sql`SELECT ${"2026-03-04T05:06:07.890Z"}::timestamp + interval '1 day' AS at,
        ${41}::int + 1 AS n, ${true}::boolean AS flag, now() AS now`
    )) as unknown as [{ at: string | Date; n: number; flag: boolean; now: string | Date }]
    const [row] = rows
    // drizzle は timestamp を文字列のまま返す（タイムゾーンなしの UTC）
    const at = row.at instanceof Date ? row.at : new Date(`${row.at.replace(" ", "T")}Z`)
    expect(at.toISOString()).toBe("2026-03-05T05:06:07.890Z")
    expect(row.n).toBe(42)
    expect(row.flag).toBe(true)
    expect(Number.isNaN(new Date(row.now).getTime())).toBe(false)
  })

  it("トランザクションが commit され、例外で rollback される", async () => {
    const { db, schema, drizzle } = ctx
    const committed = id("tx-commit")
    const rolledBack = id("tx-rollback")

    await db.transaction(async (tx) => {
      await tx.insert(schema.users).values(withEmailHash({ id: committed, email: `${committed}@example.test` }))
    })

    await expect(
      db.transaction(async (tx) => {
        await tx.insert(schema.users).values(withEmailHash({ id: rolledBack, email: `${rolledBack}@example.test` }))
        throw new Error("rollback")
      })
    ).rejects.toThrow("rollback")

    const ids = (
      await db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(drizzle.inArray(schema.users.id, [committed, rolledBack]))
    ).map((r) => r.id)
    expect(ids).toEqual([committed])
  })

  it("トランザクションの中のエラーで、それまでの書き込みが残らない", async () => {
    const { db, schema, drizzle } = ctx
    const first = id("tx-dup")

    // 2 行目は email_hash の一意のインデックスに違反する（users.email は暗号文なので、一意性は email_hash で守る。#297）
    const emailHash = `hash-${first}`
    await expect(
      db.transaction(async (tx) => {
        await tx.insert(schema.users).values(withEmailHash({ id: first, email: `${first}@example.test`, emailHash }))
        await tx.insert(schema.users).values(withEmailHash({ id: id("tx-dup2"), email: `${first}@example.test`, emailHash }))
      })
    ).rejects.toThrow()

    const rows = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(drizzle.eq(schema.users.id, first))
    expect(rows).toHaveLength(0)
  })
})
