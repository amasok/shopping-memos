// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { withEmailHash } from "@/test/userRows"

/**
 * #285 を壊しにいく実 DB のテスト。
 * - 重なった tagIds が sync.push（作成・更新・再送の作成）でも 500 にならず、関連 1 つになる
 * （tRPC の書き込みとリポジトリの作成・更新は #62 O11 で消した）
 *
 * DB_TEST_URL があるときだけ流す。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))

describe.skipIf(!TEST_DB_URL)("#285 同期ログのトランザクションと重なった tagIds: 攻撃（実 DB）", () => {
  const owner = crypto.randomUUID()
  const tagA = crypto.randomUUID()
  const tagB = crypto.randomUUID()

  type Ctx = {
    db: typeof import("@/infrastructure/db/drizzle/client").db
    schema: typeof import("@/infrastructure/db/drizzle/schema")
    drizzle: typeof import("drizzle-orm")
    push: typeof import("@/modules/sync/application/services/SyncPushService").syncPushService
  }
  let ctx: Ctx

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    ctx = {
      db: (await import("@/infrastructure/db/drizzle/client")).db,
      schema: await import("@/infrastructure/db/drizzle/schema"),
      drizzle: await import("drizzle-orm"),
      push: (await import("@/modules/sync/application/services/SyncPushService")).syncPushService,
    }
    const { db, schema } = ctx
    await db.insert(schema.users).values(withEmailHash({ id: owner, email: `${owner}@example.com` }))
    await db.insert(schema.tags).values([
      { id: tagA, name: "食品", userId: owner },
      { id: tagB, name: "日用品", userId: owner },
    ])
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  afterAll(async () => {
    if (!ctx) return
    const { db, schema, drizzle } = ctx
    await db.delete(schema.syncOperations).where(drizzle.eq(schema.syncOperations.userId, owner))
    await db.delete(schema.users).where(drizzle.eq(schema.users.id, owner))
  })

  async function links(id: string) {
    const { db, schema, drizzle } = ctx
    const rows = await db.select().from(schema.itemTags).where(drizzle.eq(schema.itemTags.itemId, id))
    return rows.map((r) => r.tagId).sort()
  }
  async function listItemsOf(listId: string) {
    const { db, schema, drizzle } = ctx
    return db.select().from(schema.listItems).where(drizzle.eq(schema.listItems.listId, listId))
  }

  const op = (over: Record<string, unknown>) => ({
    opId: crypto.randomUUID(),
    clientTime: new Date().toISOString(),
    ...over,
  })

  async function newList() {
    const id = crypto.randomUUID()
    await ctx.push.push(owner, [op({ entity: "list", type: "create", entityId: id, patch: { name: "リスト" } })] as never)
    return id
  }

  describe("sync.push", () => {
    it("item の作成: [t, t] は applied で、関連は 1 つ", async () => {
      const entityId = crypto.randomUUID()

      const { results } = await ctx.push.push(owner, [
        op({ entity: "item", type: "create", entityId, patch: { name: "牛乳", tagIds: [tagA, tagA] } }),
      ] as never)

      expect(results[0]).toMatchObject({ status: "applied" })
      expect(await links(entityId)).toEqual([tagA])
    })

    it("item の更新: [t, t, u] は applied で、関連は t と u の 1 つずつ", async () => {
      const entityId = crypto.randomUUID()
      await ctx.push.push(owner, [op({ entity: "item", type: "create", entityId, patch: { name: "牛乳" } })] as never)

      const { results } = await ctx.push.push(owner, [
        op({ entity: "item", type: "update", entityId, patch: { tagIds: [tagA, tagA, tagB] } }),
      ] as never)

      expect(results[0]).toMatchObject({ status: "applied" })
      expect(await links(entityId)).toEqual([tagA, tagB].sort())
    })

    it("item の作成の再送（同じ ID）で [t, t] を送っても、関連は 1 つ", async () => {
      const entityId = crypto.randomUUID()
      const create = (tagIds: string[]) =>
        op({ entity: "item", type: "create", entityId, patch: { name: "牛乳", tagIds } })
      await ctx.push.push(owner, [create([tagB])] as never)

      const { results } = await ctx.push.push(owner, [create([tagA, tagA])] as never)

      expect(results[0]).toMatchObject({ status: "applied" })
      expect(await links(entityId)).toEqual([tagA])
    })

    it("listItem の作成: [t, t] でも applied", async () => {
      const listId = await newList()
      const entityId = crypto.randomUUID()

      const { results } = await ctx.push.push(owner, [
        op({ entity: "listItem", type: "create", entityId, patch: { listId, name: "牛乳", tagIds: [tagA, tagA] } }),
      ] as never)

      expect(results[0]).toMatchObject({ status: "applied" })
      const [row] = (await listItemsOf(listId)).filter((i) => i.id === entityId)
      expect(row.tagIds).toEqual([tagA])
    })
  })
})
