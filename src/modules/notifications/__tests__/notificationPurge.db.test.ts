// @vitest-environment node
import { eq, sql } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createE2eeFixture, rolledBack } from "@/test/e2eeDb"
import { createNotices } from "@/test/noticesDb"

/**
 * お知らせの掃除（#376 の 1.7）を実 DB で確かめる。purgeAuthRecords から呼ばれることは auth-record-purge.test.ts で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const DAY = 24 * 60 * 60 * 1000

describe.skipIf(!TEST_DB_URL)("お知らせの掃除（実 DB）", () => {
  let client: import("postgres").Sql
  let db: import("@/infrastructure/db/drizzle/client").DrizzleDB
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let fixture: ReturnType<typeof createE2eeFixture>

  beforeAll(async () => {
    schema = await import("@/infrastructure/db/drizzle/schema")
    client = (await import("postgres")).default(TEST_DB_URL!, { max: 2, prepare: false, onnotice: () => {} })
    db = (await import("drizzle-orm/postgres-js")).drizzle(client, { schema })
    fixture = createE2eeFixture(db)
  })
  afterAll(async () => {
    await fixture?.cleanup()
    await client?.end()
  })

  // Scenario: 90 日を過ぎたお知らせが消える
  it("90 日を過ぎたお知らせは、見たかどうかによらず消え、それより新しいものは残る", async () => {
    const { purgeExpiredNotifications } = await import("../infrastructure/DrizzleNotificationRepository")
    const userId = await fixture.user()
    const now = new Date()
    const row = (kind: string, age: number, readAt: Date | null) => ({
      id: crypto.randomUUID(), userId, kind, createdAt: new Date(now.getTime() - age), readAt,
    })
    await rolledBack(db, async (tx) => {
      await tx.insert(schema.notifications).values([
        row("passkey_added", 91 * DAY, null),
        row("passkey_added", 91 * DAY, now),
        row("passkey_removed", 90 * DAY + 1, null),
        row("reset_requested", 90 * DAY, null),
        row("reset_cancelled", 89 * DAY, now),
      ])
      expect(await purgeExpiredNotifications(tx, now)).toBe(3)
      expect(await createNotices(tx).kindsOf(userId)).toEqual(["reset_cancelled", "reset_requested"])
    })
  })

  it("ほかのトランザクションが書いている行は、待たずに飛ばす（お知らせを書く側とデッドロックしない）", async () => {
    const { purgeExpiredNotifications } = await import("../infrastructure/DrizzleNotificationRepository")
    const userId = await fixture.user()
    const id = crypto.randomUUID()
    const createdAt = new Date(Date.now() - 91 * DAY)
    await db.transaction(async (holder) => {
      // 同時に動くほかのテストファイルの掃除に先に消されたら、入れ直す
      let locked: unknown[] = []
      while (locked.length === 0) {
        await db.insert(schema.notifications).values({ id, userId, kind: "passkey_added", createdAt })
        locked = await holder.select().from(schema.notifications).where(eq(schema.notifications.id, id)).for("update")
      }
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '1s'`)
        await purgeExpiredNotifications(tx, new Date())
      })
      expect(await createNotices(holder as never).kindsOf(userId)).toEqual(["passkey_added"])
    })
  })
})
