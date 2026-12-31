// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { waitUntilBlocked } from "@/test/dbRace"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createNotices } from "@/test/noticesDb"
import type { SealedValue } from "@/modules/e2ee/domain/crypto"
import { parseAgentActivities, type AgentAction } from "../domain/agentActivity"
import type { CountedNotice } from "../domain/notificationKinds"

/**
 * お知らせの書き込み（#376 の 1.2）を実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const BASE = Date.now() - 60 * 60 * 1000
const at = (seconds: number) => new Date(BASE + seconds * 1000)

describe.skipIf(!TEST_DB_URL)("runWithNotices（実 DB）", () => {
  let client: import("postgres").Sql
  let db: import("@/infrastructure/db/drizzle/client").DrizzleDB
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let drizzle: typeof import("drizzle-orm")
  let runWithNotices: typeof import("../infrastructure/runWithNotices").runWithNotices
  let fixture: ReturnType<typeof createE2eeFixture>
  let notices: ReturnType<typeof createNotices>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    const postgres = (await import("postgres")).default
    schema = await import("@/infrastructure/db/drizzle/schema")
    drizzle = await import("drizzle-orm")
    client = postgres(TEST_DB_URL!, { max: 5, prepare: false, onnotice: () => {} })
    db = (await import("drizzle-orm/postgres-js")).drizzle(client, { schema })
    runWithNotices = (await import("../infrastructure/runWithNotices")).runWithNotices
    fixture = createE2eeFixture(db)
    notices = createNotices(db)
  })
  afterAll(async () => {
    await fixture?.cleanup()
    await client?.end()
  })

  it("受け取る人ごとに 1 行入れ、同じ人を 2 回渡しても 1 行で、いない人は飛ばす", async () => {
    const [a, b] = [await fixture.user(), await fixture.user()]
    const groupId = crypto.randomUUID()
    const result = await runWithNotices(db, async (_tx, writer) => {
      await writer.add([b, a, a, crypto.randomUUID()], { kind: "group_deleted", groupId }, at(1))
      return "done"
    })
    expect(result).toBe("done")
    for (const user of [a, b]) {
      expect(await notices.of(user)).toMatchObject([{ kind: "group_deleted", groupId, createdAt: at(1), readAt: null }])
    }
  })

  it("受け取る人がいなければ何もしない", async () => {
    await expect(
      runWithNotices(db, (_tx, writer) => writer.add([], { kind: "passkey_added" }, at(1)))
    ).resolves.toBeUndefined()
  })

  // Scenario: 申し込みをくり返しても 1 件のまま
  it("まだ見ていない同じ種類・同じグループの行は、日時だけを新しくする。別のグループと別の種類は別の行になる", async () => {
    const user = await fixture.user()
    const [first, second] = [crypto.randomUUID(), crypto.randomUUID()]
    const add = (kind: "group_removed" | "group_deleted", groupId: string, seconds: number) =>
      runWithNotices(db, (_tx, writer) => writer.add([user], { kind, groupId }, at(seconds)))
    await add("group_removed", first, 1)
    const [before] = await notices.of(user)
    await add("group_removed", first, 9)
    expect(await notices.of(user)).toEqual([{ ...before, createdAt: at(9) }])
    await add("group_removed", second, 2)
    await add("group_deleted", first, 3)
    expect(await notices.of(user)).toHaveLength(3)
  })

  // Scenario: 見た後の新しい出来事は別の 1 件になる
  it("見た行は変えず、新しい行を足す", async () => {
    const user = await fixture.user()
    const add = (seconds: number) => runWithNotices(db, (_tx, w) => w.add([user], { kind: "passkey_added" }, at(seconds)))
    await add(1)
    await notices.markAllRead(user)
    await add(2)
    await add(3)
    const rows = await notices.of(user)
    expect(rows.map(({ createdAt, readAt }) => [createdAt, readAt !== null])).toEqual([[at(3), false], [at(1), true]])
  })

  describe("外部のエージェントの操作の件数（#433）", () => {
    const add = (user: string, kind: CountedNotice["kind"], itemCount: number, seconds: number) =>
      runWithNotices(db, (_tx, writer) => writer.add([user], { kind, itemCount }, at(seconds)))

    // Scenario: 追加の件数がまとまる
    it("まだ見ていない間は、同じ種類の 1 行に件数を足し、日時を新しくする。別の種類には足さない", async () => {
      const user = await fixture.user()
      await add(user, "mcp_items_added", 10, 1)
      await add(user, "mcp_items_added", 2, 3)
      await add(user, "mcp_items_updated", 1, 2)
      expect(await notices.of(user)).toMatchObject([
        { kind: "mcp_items_added", itemCount: 12, createdAt: at(3), readAt: null },
        { kind: "mcp_items_updated", itemCount: 1, createdAt: at(2), readAt: null },
      ])
    })

    // Scenario: 見た後の操作は新しく数える
    it("見た行の件数は変えず、新しい行で数え直す", async () => {
      const user = await fixture.user()
      await add(user, "mcp_items_added", 5, 1)
      await notices.markAllRead(user)
      await add(user, "mcp_items_added", 2, 2)
      expect((await notices.of(user)).map(({ itemCount, readAt }) => [itemCount, readAt !== null])).toEqual([
        [2, false],
        [5, true],
      ])
    })

    // Scenario: 件数のない前のお知らせと重なったら数を出さない
    it("件数を持たない前の行と重なったら、件数は空のままで、日時だけを新しくする", async () => {
      const user = await fixture.user()
      await db
        .insert(schema.notifications)
        .values({ id: crypto.randomUUID(), userId: user, kind: "mcp_items_deleted", createdAt: at(1) })
      await add(user, "mcp_items_deleted", 2, 2)
      expect(await notices.of(user)).toMatchObject([{ kind: "mcp_items_deleted", itemCount: null, createdAt: at(2) }])
    })

    it("同時に足しても、件数を取りこぼさない", async () => {
      const user = await fixture.user()
      await Promise.all([1, 2, 3, 4].map((count) => add(user, "mcp_items_added", count, count)))
      expect(await notices.of(user)).toMatchObject([{ itemCount: 10 }])
    })
  })

  describe("グループの商品への、エージェントの操作（#428）", () => {
    const kind = "group_agent_items_deleted"
    const deletion = (n: number) => ({ id: `id-${n}`, value: `e1.g${n}` as SealedValue, count: 1 })
    const add = (users: string[], groupId: string, by: AgentAction, seconds: number) =>
      runWithNotices(db, (_tx, writer) => writer.add(users, { kind, groupId, by }, at(seconds)))

    it("受け取る人ごとに 1 行にし、合計と、操作した人ごとの件数と名前を足す。別のグループには足さない", async () => {
      const [a, b] = [await fixture.user(), await fixture.user()]
      const groupId = crypto.randomUUID()
      await add([a, b], groupId, { userId: a, itemCount: 1, deleted: deletion(1) }, 1)
      await add([a, b], groupId, { userId: b, itemCount: 2 }, 2)
      await add([a, b], groupId, { userId: a, itemCount: 1, deleted: deletion(2) }, 3)
      await add([a], crypto.randomUUID(), { userId: b, itemCount: 7 }, 0)
      const details = [
        { userId: a, itemCount: 2, deleted: [deletion(2), deletion(1)] },
        { userId: b, itemCount: 2, deleted: [] },
      ]
      const together = { kind, groupId, itemCount: 4, details, createdAt: at(3), readAt: null }
      expect(await notices.of(b)).toMatchObject([together])
      expect(await notices.of(a)).toMatchObject([together, { itemCount: 7, details: [{ userId: b, itemCount: 7 }] }])
    })

    it("受け取る人ごとに前の内訳が違っても、それぞれの行に足し、ほかの人の行と混ぜない", async () => {
      const [a, b, c] = [await fixture.user(), await fixture.user(), await fixture.user()]
      const groupId = crypto.randomUUID()
      await add([a], groupId, { userId: a, itemCount: 5, deleted: deletion(1) }, 1)
      await add([b], groupId, { userId: b, itemCount: 3 }, 1)
      await add([a, b, c], groupId, { userId: c, itemCount: 1, deleted: deletion(2) }, 2)
      const latest = { userId: c, itemCount: 1, deleted: [deletion(2)] }
      const detailsOf = async (user: string) => (await notices.of(user)).map(({ details }) => details)
      expect(await detailsOf(a)).toEqual([[{ userId: a, itemCount: 5, deleted: [deletion(1)] }, latest]])
      expect(await detailsOf(b)).toEqual([[{ userId: b, itemCount: 3, deleted: [] }, latest]])
      expect(await detailsOf(c)).toEqual([[latest]])
    })

    // Scenario: 多くなっても人ごとの件数は落ちない
    it("25 回消すと、名前は新しい 20 回分だけになり、件数は 25 件のまま", async () => {
      const user = await fixture.user()
      const groupId = crypto.randomUUID()
      for (let n = 1; n <= 25; n++) await add([user], groupId, { userId: user, itemCount: 1, deleted: deletion(n) }, n)
      const deleted = Array.from({ length: 20 }, (_, i) => deletion(25 - i))
      expect(await notices.of(user)).toMatchObject([{ itemCount: 25, details: [{ userId: user, itemCount: 25, deleted }] }])
    })

    it("同時に足しても、人ごとの件数も名前も取りこぼさない", async () => {
      const [a, b] = [await fixture.user(), await fixture.user()]
      const groupId = crypto.randomUUID()
      await Promise.all(
        [1, 2, 3, 4].map((n) => add([a, b], groupId, { userId: n % 2 ? a : b, itemCount: n, deleted: deletion(n) }, n))
      )
      for (const user of [a, b]) {
        const [{ itemCount, details }] = await notices.of(user)
        expect(itemCount).toBe(10)
        const counts = parseAgentActivities(details)!.map((each) => [each.userId, each.itemCount, each.deleted.length])
        expect(counts.sort()).toEqual([[a, 4, 2], [b, 6, 2]].sort())
      }
    })

    it("見た行の内訳は変えず、新しい行で数え直す", async () => {
      const user = await fixture.user()
      const groupId = crypto.randomUUID()
      await add([user], groupId, { userId: user, itemCount: 5 }, 1)
      await notices.markAllRead(user)
      await add([user], groupId, { userId: user, itemCount: 2 }, 2)
      expect((await notices.of(user)).map(({ details }) => details)).toEqual([
        [{ userId: user, itemCount: 2, deleted: [] }],
        [{ userId: user, itemCount: 5, deleted: [] }],
      ])
    })
  })

  // Scenario: 失敗した出来事のお知らせは残らない
  it("work が投げたら、行も残らない", async () => {
    const user = await fixture.user()
    const failing = runWithNotices(db, async (_tx, writer) => {
      await writer.add([user], { kind: "passkey_added" }, at(1))
      throw new Error("failed")
    })
    await expect(failing).rejects.toThrow("failed")
    expect(await notices.of(user)).toEqual([])
  })

  it("アドレスの HMAC で引くときも、登録済みの人だけに入り、いない人では何も起きない", async () => {
    const user = await fixture.user()
    const [{ emailHash }] = await db.select().from(schema.users).where(drizzle.eq(schema.users.id, user))
    await runWithNotices(db, async (_tx, writer) => {
      await writer.addByEmailHash(emailHash, { kind: "invite_received" }, at(1))
      await writer.addByEmailHash("unknown", { kind: "invite_received" }, at(1))
    })
    expect(await notices.of(user)).toMatchObject([{ kind: "invite_received", groupId: "" }])
  })

  it("条件に合わない人には入れない", async () => {
    const user = await fixture.user()
    const [{ emailHash }] = await db.select().from(schema.users).where(drizzle.eq(schema.users.id, user))
    const never = drizzle.sql`false`
    await runWithNotices(db, (_tx, w) => w.addByEmailHash(emailHash, { kind: "invite_received" }, at(1), never))
    expect(await notices.of(user)).toEqual([])
  })

  it.each([false, true])("相手が消える途中なら待ち、消えた後は飛ばす（まだ見ていない行がある: %s）", async (hasUnread) => {
    const user = await fixture.user()
    const add = () => runWithNotices(db, (_tx, w) => w.add([user], { kind: "invite_received" }, at(1)))
    if (hasUnread) await add()
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    let locked = () => {}
    const ready = new Promise<void>((resolve) => (locked = resolve))
    const departing = db.transaction(async (tx) => {
      await tx.select().from(schema.users).where(drizzle.eq(schema.users.id, user)).for("update")
      locked()
      await held
      await tx.delete(schema.users).where(drizzle.eq(schema.users.id, user))
    })
    await ready
    let settled = false
    const adding = add().finally(() => (settled = true))
    await waitUntilBlocked(adding)
    expect(settled).toBe(false)
    release()
    await expect(Promise.all([departing, adding])).resolves.toBeDefined()
    expect(await notices.of(user)).toEqual([])
  })
})
