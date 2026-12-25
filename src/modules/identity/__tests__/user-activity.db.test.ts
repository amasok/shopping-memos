// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { withEmailHash } from "@/test/userRows"
import { SEEN_INTERVAL_MS, recordUserSeen } from "../infrastructure/repositories/userActivity"

/** 最後に使った日時（#299）を実 DB で確かめる。DB_TEST_URL があるときだけ流す（npm run test:db） */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const HOUR = 60 * 60 * 1000
const NOW = new Date("2026-12-22T03:00:00.000Z")

describe.skipIf(!TEST_DB_URL)("最後に使った日時（実 DB）", () => {
  const [user, other] = [crypto.randomUUID(), crypto.randomUUID()]
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let drizzle: typeof import("drizzle-orm")
  let caller: ReturnType<typeof import("@/infrastructure/trpc/routers/sync").syncRouter.createCaller>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    drizzle = await import("drizzle-orm")
    caller = (await import("@/infrastructure/trpc/routers/sync")).syncRouter.createCaller({ userId: user })
    await db.insert(schema.users).values(withEmailHash([user, other].map((id) => ({ id, email: `${id}@example.com` }))))
  })

  afterAll(async () => {
    if (db) await db.delete(schema.users).where(drizzle.inArray(schema.users.id, [user, other]))
  })

  const setSeen = (lastSeenAt: Date) =>
    db.update(schema.users).set({ lastSeenAt, updatedAt: lastSeenAt }).where(drizzle.inArray(schema.users.id, [user, other]))
  const rowOf = async (id: string) => (await db.select().from(schema.users).where(drizzle.eq(schema.users.id, id)))[0]

  it("sync.pull は 1 日に 1 回だけ書く", async () => {
    const hourAgo = new Date(Date.now() - HOUR)
    await setSeen(hourAgo)
    await caller.pull({ protocolVersion: 4 })
    expect((await rowOf(user)).lastSeenAt).toEqual(hourAgo)

    const dayAgo = new Date(Date.now() - 25 * HOUR)
    await setSeen(dayAgo)
    await caller.pull({ protocolVersion: 4 })
    expect(Date.now() - (await rowOf(user)).lastSeenAt.getTime()).toBeLessThan(HOUR)
    expect((await rowOf(user)).updatedAt).toEqual(dayAgo)
    expect((await rowOf(other)).lastSeenAt).toEqual(dayAgo)
  })

  it("ちょうど 1 日で書き、その手前では書かない", async () => {
    const almost = new Date(NOW.getTime() - SEEN_INTERVAL_MS + 1)
    await setSeen(almost)
    await recordUserSeen(db, user, NOW, { minIntervalMs: SEEN_INTERVAL_MS })
    expect((await rowOf(user)).lastSeenAt).toEqual(almost)
    await setSeen(new Date(NOW.getTime() - SEEN_INTERVAL_MS))
    await recordUserSeen(db, user, NOW, { minIntervalMs: SEEN_INTERVAL_MS })
    expect((await rowOf(user)).lastSeenAt).toEqual(NOW)
  })

  it("前の記録より古い時刻には戻さない", async () => {
    await setSeen(NOW)
    await recordUserSeen(db, user, new Date(NOW.getTime() - HOUR))
    expect((await rowOf(user)).lastSeenAt).toEqual(NOW)
  })
})

describe("最後に使った日時の記録の失敗", () => {
  it("DB のエラーでも投げず、ログに値を出さない", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    const error = Object.assign(new Error("Failed query: update users params: secret-user"), { params: ["secret-user"] })
    const db = { update: () => ({ set: () => ({ where: () => Promise.reject(error) }) }) }
    await expect(recordUserSeen(db as never, "secret-user", NOW)).resolves.toBeUndefined()
    expect(log).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(log.mock.calls)).not.toContain("secret-user")
    log.mockRestore()
  })
})
