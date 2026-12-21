// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { withEmailHash } from "@/test/userRows"

/**
 * 商品の作成のトランザクション（#279）を壊しにいく実 DB のテスト。
 * 重複したタグ ID、グループ・ほかのグループのタグ、論理削除済みのタグ、同時作成、sync.push の不正なタグ
 *
 * DB_TEST_URL があるときだけ流す。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))

describe.skipIf(!TEST_DB_URL)("商品の作成のトランザクション: 攻撃（実 DB）", () => {
  const owner = crypto.randomUUID()
  const stranger = crypto.randomUUID()
  const group = crypto.randomUUID()
  const otherGroup = crypto.randomUUID()
  const personalTag = crypto.randomUUID()
  const groupTag = crypto.randomUUID()
  const otherGroupTag = crypto.randomUUID()
  const deletedTag = crypto.randomUUID()

  type Ctx = {
    db: typeof import("@/infrastructure/db/drizzle/client").db
    schema: typeof import("@/infrastructure/db/drizzle/schema")
    drizzle: typeof import("drizzle-orm")
    items: typeof import("@/modules/catalog/infrastructure/repositories/DrizzleItemRepository").itemRepository
    catalog: typeof import("@/infrastructure/trpc/routers/catalog").catalogRouter
    push: typeof import("@/modules/sync/application/services/SyncPushService").syncPushService
  }
  let ctx: Ctx

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    ctx = {
      db: (await import("@/infrastructure/db/drizzle/client")).db,
      schema: await import("@/infrastructure/db/drizzle/schema"),
      drizzle: await import("drizzle-orm"),
      items: (await import("@/modules/catalog/infrastructure/repositories/DrizzleItemRepository"))
        .itemRepository,
      catalog: (await import("@/infrastructure/trpc/routers/catalog")).catalogRouter,
      push: (await import("@/modules/sync/application/services/SyncPushService")).syncPushService,
    }
    const { db, schema } = ctx
    await db.insert(schema.users).values(withEmailHash([owner, stranger].map((u) => ({ id: u, email: `${u}@example.com` }))))
    await db.insert(schema.groups).values([
      { id: group, name: "g", inviteCode: group.slice(0, 8).toUpperCase() },
      { id: otherGroup, name: "o", inviteCode: otherGroup.slice(0, 8).toUpperCase() },
    ])
    await db.insert(schema.groupMembers).values([
      { id: crypto.randomUUID(), groupId: group, userId: owner },
      { id: crypto.randomUUID(), groupId: otherGroup, userId: stranger },
    ])
    await db.insert(schema.tags).values([
      { id: personalTag, name: "個人", userId: owner },
      { id: groupTag, name: "グループ", userId: owner, groupId: group },
      { id: otherGroupTag, name: "他グループ", userId: stranger, groupId: otherGroup },
      { id: deletedTag, name: "削除済み", userId: owner, deletedAt: new Date() },
    ])
  })

  afterAll(async () => {
    if (!ctx) return
    const { db, schema, drizzle } = ctx
    await db.delete(schema.syncOperations).where(drizzle.inArray(schema.syncOperations.userId, [owner, stranger]))
    await db.delete(schema.users).where(drizzle.inArray(schema.users.id, [owner, stranger]))
    await db.delete(schema.groups).where(drizzle.inArray(schema.groups.id, [group, otherGroup]))
  })

  const as = (userId: string) => ctx.catalog.createCaller({ userId } as never)

  async function rawItem(id: string) {
    const { db, schema, drizzle } = ctx
    const [row] = await db.select().from(schema.items).where(drizzle.eq(schema.items.id, id))
    return row
  }
  async function links(id: string) {
    const { db, schema, drizzle } = ctx
    const rows = await db.select().from(schema.itemTags).where(drizzle.eq(schema.itemTags.itemId, id))
    return rows.map((r) => r.tagId).sort()
  }

  it("リポジトリ: 重複したタグ ID ([t, t]) は 1 つにまとめて作られ、関連は 1 つ（#285）", async () => {
    const id = crypto.randomUUID()

    await ctx.items.create({ id, name: "牛乳", quantity: 1, userId: owner, tagIds: [personalTag, personalTag] })

    expect(await rawItem(id)).toBeDefined()
    expect(await links(id)).toEqual([personalTag])
  })

  it("router: 重複したタグ ID ([t, t]) の createItem は通り、関連は 1 つ（#285）", async () => {
    const id = crypto.randomUUID()

    await as(owner).createItem({ id, name: "牛乳", quantity: 1, tagIds: [personalTag, personalTag] })

    expect(await rawItem(id)).toBeDefined()
    expect(await links(id)).toEqual([personalTag])
  })

  it("router: グループのタグを付けたグループの商品は、商品とタグの関連が両方残る", async () => {
    const id = crypto.randomUUID()

    await as(owner).createItem({ id, name: "牛乳", quantity: 1, groupId: group, tagIds: [groupTag] })

    expect((await rawItem(id))?.groupId).toBe(group)
    expect(await links(id)).toEqual([groupTag])
  })

  it("router: グループのタグを個人の商品に付けると断られ、商品は残らない", async () => {
    const id = crypto.randomUUID()

    await expect(
      as(owner).createItem({ id, name: "牛乳", quantity: 1, tagIds: [groupTag] })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })

    expect(await rawItem(id)).toBeUndefined()
  })

  it("router: 個人のタグをグループの商品に付けると断られ、商品は残らない", async () => {
    const id = crypto.randomUUID()

    await expect(
      as(owner).createItem({ id, name: "牛乳", quantity: 1, groupId: group, tagIds: [personalTag] })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })

    expect(await rawItem(id)).toBeUndefined()
  })

  it("router: ほかのグループのタグを付けると断られ、商品は残らない", async () => {
    const id = crypto.randomUUID()

    await expect(
      as(owner).createItem({ id, name: "牛乳", quantity: 1, groupId: group, tagIds: [otherGroupTag] })
    ).rejects.toThrow()

    expect(await rawItem(id)).toBeUndefined()
    expect(await links(id)).toEqual([])
  })

  it("router: 入っていないグループへの作成は断られ、商品は残らない", async () => {
    const id = crypto.randomUUID()

    await expect(
      as(owner).createItem({ id, name: "牛乳", quantity: 1, groupId: otherGroup, tagIds: [] })
    ).rejects.toThrow()

    expect(await rawItem(id)).toBeUndefined()
  })

  it("router: 論理削除済みのタグを付けると断られ、商品は残らない", async () => {
    const id = crypto.randomUUID()

    await expect(
      as(owner).createItem({ id, name: "牛乳", quantity: 1, tagIds: [deletedTag] })
    ).rejects.toThrow()

    expect(await rawItem(id)).toBeUndefined()
  })

  it("リポジトリ: 失敗した作成のあとでも、同じ ID の作成は成功する (ID が消費されない)", async () => {
    const id = crypto.randomUUID()
    await expect(
      ctx.items.create({ id, name: "a", quantity: 1, userId: owner, tagIds: [crypto.randomUUID()] })
    ).rejects.toThrow()

    await ctx.items.create({ id, name: "b", quantity: 1, userId: owner, tagIds: [personalTag] })

    expect((await rawItem(id))?.name).toBe("b")
    expect(await links(id)).toEqual([personalTag])
  })

  it("リポジトリ: 同じ ID の同時作成は 1 件だけ成功し、商品とタグの関連は 1 組だけ残る", async () => {
    const id = crypto.randomUUID()

    const results = await Promise.allSettled(
      [0, 1, 2, 3].map(() =>
        ctx.items.create({ id, name: "牛乳", quantity: 1, userId: owner, tagIds: [personalTag] })
      )
    )

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
    expect(await links(id)).toEqual([personalTag])
  })

  it("リポジトリ: 同時作成の一部が失敗しても、成功したものだけが残る", async () => {
    const good = crypto.randomUUID()
    const bad = crypto.randomUUID()

    const [g, b] = await Promise.allSettled([
      ctx.items.create({ id: good, name: "a", quantity: 1, userId: owner, tagIds: [personalTag] }),
      ctx.items.create({ id: bad, name: "b", quantity: 1, userId: owner, tagIds: [crypto.randomUUID()] }),
    ])

    expect(g.status).toBe("fulfilled")
    expect(b.status).toBe("rejected")
    expect(await rawItem(good)).toBeDefined()
    expect(await rawItem(bad)).toBeUndefined()
  })

  it("sync.push: 存在しないタグを付けた item の create は、拒否され、商品が残らない", async () => {
    const entityId = crypto.randomUUID()

    const { results } = await ctx.push.push(owner, [
      {
        opId: crypto.randomUUID(),
        entity: "item",
        type: "create",
        entityId,
        clientTime: "2026-01-01T00:00:00.000Z",
        patch: { name: "牛乳", tagIds: [crypto.randomUUID()] },
      },
    ])

    expect(results[0]).toMatchObject({ status: "rejected" })
    expect(await rawItem(entityId)).toBeUndefined()
    expect(await links(entityId)).toEqual([])
  })

  it("sync.push: ほかのグループのタグを付けた item の create は、拒否され、商品が残らない", async () => {
    const entityId = crypto.randomUUID()

    const { results } = await ctx.push.push(owner, [
      {
        opId: crypto.randomUUID(),
        entity: "item",
        type: "create",
        entityId,
        clientTime: "2026-01-01T00:00:00.000Z",
        patch: { name: "牛乳", groupId: group, tagIds: [otherGroupTag] },
      },
    ])

    expect(results[0]).toMatchObject({ status: "rejected" })
    expect(await rawItem(entityId)).toBeUndefined()
  })

  it("sync.push: 重複したタグ ID を付けた item の create は、商品が半端に残らない", async () => {
    const entityId = crypto.randomUUID()

    const { results } = await ctx.push
      .push(owner, [
        {
          opId: crypto.randomUUID(),
          entity: "item",
          type: "create",
          entityId,
          clientTime: "2026-01-01T00:00:00.000Z",
          patch: { name: "牛乳", tagIds: [personalTag, personalTag] },
        },
      ])
      .catch(() => ({ results: [{ status: "threw" }] }))

    const row = await rawItem(entityId)
    if (results[0].status === "applied") {
      expect(row).toBeDefined()
      expect(await links(entityId)).toEqual([personalTag])
    } else {
      expect(row).toBeUndefined()
      expect(await links(entityId)).toEqual([])
    }
  })
})
