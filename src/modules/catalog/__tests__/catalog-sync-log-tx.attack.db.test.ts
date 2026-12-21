// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { withEmailHash } from "@/test/userRows"

/**
 * #285 を壊しにいく実 DB のテスト。
 * - 重なった tagIds が shopping.addNewItemToList / createList / sync.push（作成・更新・再送の作成）でも 500 にならず、関連 1 つになる
 * - トランザクションの中で外の db を使っていない（テストの DB 接続は max 1 なので、外を使うと止まる）
 * - executor を渡さない既存の呼び出し（itemRepository / tagRepository）の振る舞いが変わっていない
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
  const takenOpId = crypto.randomUUID()

  type Ctx = {
    db: typeof import("@/infrastructure/db/drizzle/client").db
    schema: typeof import("@/infrastructure/db/drizzle/schema")
    drizzle: typeof import("drizzle-orm")
    catalog: typeof import("@/infrastructure/trpc/routers/catalog").catalogRouter
    shopping: typeof import("@/infrastructure/trpc/routers/shopping").shoppingRouter
    push: typeof import("@/modules/sync/application/services/SyncPushService").syncPushService
    items: typeof import("@/modules/catalog/infrastructure/repositories/DrizzleItemRepository").itemRepository
    tags: typeof import("@/modules/catalog/infrastructure/repositories/DrizzleTagRepository").tagRepository
  }
  let ctx: Ctx

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    ctx = {
      db: (await import("@/infrastructure/db/drizzle/client")).db,
      schema: await import("@/infrastructure/db/drizzle/schema"),
      drizzle: await import("drizzle-orm"),
      catalog: (await import("@/infrastructure/trpc/routers/catalog")).catalogRouter,
      shopping: (await import("@/infrastructure/trpc/routers/shopping")).shoppingRouter,
      push: (await import("@/modules/sync/application/services/SyncPushService")).syncPushService,
      items: (await import("@/modules/catalog/infrastructure/repositories/DrizzleItemRepository")).itemRepository,
      tags: (await import("@/modules/catalog/infrastructure/repositories/DrizzleTagRepository")).tagRepository,
    }
    const { db, schema } = ctx
    await db.insert(schema.users).values(withEmailHash({ id: owner, email: `${owner}@example.com` }))
    await db.insert(schema.tags).values([
      { id: tagA, name: "食品", userId: owner },
      { id: tagB, name: "日用品", userId: owner },
    ])
    await db.insert(schema.syncOperations).values({
      id: takenOpId,
      userId: owner,
      entity: "item",
      entityId: crypto.randomUUID(),
      operation: "create",
      payload: "{}",
    })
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

  const catalog = () => ctx.catalog.createCaller({ userId: owner } as never)
  const shopping = () => ctx.shopping.createCaller({ userId: owner } as never)

  function failNextSyncLog() {
    vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(takenOpId as ReturnType<typeof crypto.randomUUID>)
  }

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
  async function catalogItemsNamed(name: string) {
    const { db, schema, drizzle } = ctx
    // 名前は暗号化されるので、読んでから比べる（#297）
    const rows = await db.select().from(schema.items).where(drizzle.eq(schema.items.userId, owner))
    return rows.filter((r) => r.name === name)
  }
  async function listItemsOf(listId: string) {
    const { db, schema, drizzle } = ctx
    return db.select().from(schema.listItems).where(drizzle.eq(schema.listItems.listId, listId))
  }

  async function newList() {
    const id = crypto.randomUUID()
    await shopping().createList({ id, name: "リスト" })
    return id
  }

  const op = (over: Record<string, unknown>) => ({
    opId: crypto.randomUUID(),
    clientTime: new Date().toISOString(),
    ...over,
  })

  describe("shopping.addNewItemToList", () => {
    it("[t, t] で通り、カタログの商品の関連は 1 つ、リストの商品の tagIds も重ならない", async () => {
      const listId = await newList()
      const name = `重複-${crypto.randomUUID()}`

      const added = await shopping().addNewItemToList({ listId, name, tagIds: [tagA, tagA] })

      const [catalogItem] = await catalogItemsNamed(name)
      expect(catalogItem).toBeDefined()
      expect(await links(catalogItem.id)).toEqual([tagA])
      expect(added.tagIds).toEqual([tagA])
    })

    it("[t, u, t] は最初に出た順で 2 つになる", async () => {
      const listId = await newList()
      const name = `重複2-${crypto.randomUUID()}`

      const added = await shopping().addNewItemToList({ listId, name, tagIds: [tagB, tagA, tagB] })

      const [catalogItem] = await catalogItemsNamed(name)
      expect(await links(catalogItem.id)).toEqual([tagA, tagB].sort())
      expect(added.tagIds).toEqual([tagB, tagA])
    })

    it("同期ログが失敗したら、カタログの商品もリストの商品も残らない", async () => {
      const listId = await newList()
      const name = `失敗-${crypto.randomUUID()}`
      // addNewItemToList は、カタログの商品の ID、同期ログの ID の順に採番する。2 つ目だけを使用済みにする
      const real = crypto.randomUUID.bind(crypto)
      vi.spyOn(crypto, "randomUUID")
        .mockImplementationOnce(real)
        .mockReturnValueOnce(takenOpId as ReturnType<typeof crypto.randomUUID>)

      await expect(shopping().addNewItemToList({ listId, name, tagIds: [tagA] })).rejects.toThrow()

      expect(await catalogItemsNamed(name)).toEqual([])
      expect((await listItemsOf(listId)).filter((i) => i.name === name)).toEqual([])
    })
  })

  describe("shopping.createList", () => {
    it("tagIds が [t, t] でも通る", async () => {
      const id = crypto.randomUUID()
      await catalog().createItem({ id: crypto.randomUUID(), name: "牛乳", quantity: 1, tagIds: [tagA] })

      const list = await shopping().createList({ id, name: "重複", tagIds: [tagA, tagA] })

      expect(list).toBeTruthy()
    })
  })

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
      await catalog().createItem({ id: entityId, name: "牛乳", quantity: 1, tagIds: [] })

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

  describe("トランザクションの中で外の db を使わない（接続 1 本で止まらない）", () => {
    it("商品・タグのすべての書き込みが、時間内に終わる", async () => {
      const id = crypto.randomUUID()
      const tagId = crypto.randomUUID()
      const svc = catalog()

      await svc.createItem({ id, name: "牛乳", quantity: 1, tagIds: [tagA, tagB] })
      await svc.updateItem({ id, name: "豆乳", tagIds: [tagB] })
      await svc.markItemAsPurchased({ id })
      await svc.markItemAsUnpurchased({ id })
      await svc.deleteItem({ id })
      await svc.createTag({ id: tagId, name: "冷凍" })
      await svc.updateTag({ id: tagId, name: "冷蔵" })
      await svc.deleteTag({ id: tagId })

      expect((await rawItem(id))?.deletedAt).not.toBeNull()
    }, 10_000)

    it("同時に何件作っても止まらず、すべて 1 件ずつ残る", async () => {
      const ids = Array.from({ length: 8 }, () => crypto.randomUUID())

      await Promise.all(
        ids.map((id) => catalog().createItem({ id, name: "同時", quantity: 1, tagIds: [tagA, tagA] }))
      )

      for (const id of ids) expect(await links(id)).toEqual([tagA])
    }, 10_000)

    it("存在しない商品の更新・削除は NOT_FOUND 系で失敗し、同期ログを残さない", async () => {
      const id = crypto.randomUUID()

      await expect(catalog().updateItem({ id, name: "x" })).rejects.toThrow()
      await expect(catalog().deleteItem({ id })).rejects.toThrow()
      await expect(catalog().markItemAsPurchased({ id })).rejects.toThrow()

      const { db, schema, drizzle } = ctx
      const logs = await db.select().from(schema.syncOperations).where(drizzle.eq(schema.syncOperations.entityId, id))
      expect(logs).toEqual([])
    })

    it("失敗のあとにも接続が戻り、次の書き込みが通る", async () => {
      const failed = crypto.randomUUID()
      failNextSyncLog()
      await expect(catalog().createItem({ id: failed, name: "a", quantity: 1, tagIds: [] })).rejects.toThrow()
      expect(await rawItem(failed)).toBeUndefined()

      const id = crypto.randomUUID()
      await catalog().createItem({ id, name: "b", quantity: 1, tagIds: [] })

      expect(await rawItem(id)).toBeDefined()
    }, 10_000)
  })

  describe("executor を渡さない既存の呼び出し", () => {
    const userId = () => owner

    it("itemRepository.create: 商品とタグの関連が残り、重なりは 1 つ（同期ログは書かない）", async () => {
      const id = crypto.randomUUID()

      await ctx.items.create({ id, name: "牛乳", quantity: 1, userId: userId(), tagIds: [tagA, tagA, tagB] })

      expect(await links(id)).toEqual([tagA, tagB].sort())
      const { db, schema, drizzle } = ctx
      expect(await db.select().from(schema.syncOperations).where(drizzle.eq(schema.syncOperations.entityId, id))).toEqual([])
    })

    it("itemRepository.update: スキーマを通らない [t, t, u] でも主キーの違反にならず、関連は 1 つずつ", async () => {
      const id = crypto.randomUUID()
      await ctx.items.create({ id, name: "牛乳", quantity: 1, userId: userId(), tagIds: [] })

      await ctx.items.update({ id, tagIds: [tagA, tagA, tagB] }, userId())

      expect(await links(id)).toEqual([tagA, tagB].sort())
    })

    it("itemRepository.update: 存在しないタグで失敗したら、行もタグも元のまま（自前のトランザクション）", async () => {
      const id = crypto.randomUUID()
      await ctx.items.create({ id, name: "牛乳", quantity: 1, userId: userId(), tagIds: [tagA] })

      await expect(
        ctx.items.update({ id, name: "豆乳", tagIds: [crypto.randomUUID()] }, userId())
      ).rejects.toThrow()

      expect((await rawItem(id))?.name).toBe("牛乳")
      expect(await links(id)).toEqual([tagA])
    })

    it("itemRepository.update: tagIds を [] にすると関連が全部消える。tagIds を省くと変わらない", async () => {
      const id = crypto.randomUUID()
      await ctx.items.create({ id, name: "牛乳", quantity: 1, userId: userId(), tagIds: [tagA] })

      await ctx.items.update({ id, name: "豆乳" }, userId())
      expect(await links(id)).toEqual([tagA])

      await ctx.items.update({ id, tagIds: [] }, userId())
      expect(await links(id)).toEqual([])
    })

    it("itemRepository.markAsPurchased / markAsUnpurchased / delete と tagRepository の create / update / delete が単独で動く", async () => {
      const id = crypto.randomUUID()
      const tagId = crypto.randomUUID()
      await ctx.items.create({ id, name: "牛乳", quantity: 1, userId: userId(), tagIds: [tagA] })

      expect((await ctx.items.markAsPurchased(id, userId())).purchasedAt).not.toBeNull()
      expect((await ctx.items.markAsUnpurchased(id, userId())).purchasedAt).toBeNull()
      await ctx.items.delete(id, userId())
      expect((await rawItem(id))?.deletedAt).not.toBeNull()

      await ctx.tags.create({ id: tagId, name: "冷凍", userId: userId() })
      expect((await ctx.tags.update({ id: tagId, name: "冷蔵" }, userId())).name).toBe("冷蔵")
      await ctx.tags.delete(tagId, userId())
      const { db, schema, drizzle } = ctx
      const [t] = await db.select().from(schema.tags).where(drizzle.eq(schema.tags.id, tagId))
      expect(t.deletedAt).not.toBeNull()
    })

    it("itemRepository.create に外のトランザクションを渡すと、その巻き戻しで商品も関連も消える", async () => {
      const id = crypto.randomUUID()
      const { db } = ctx

      await expect(
        db.transaction(async (tx) => {
          await ctx.items.create({ id, name: "牛乳", quantity: 1, userId: owner, tagIds: [tagA] }, tx)
          throw new Error("rollback")
        })
      ).rejects.toThrow("rollback")

      expect(await rawItem(id)).toBeUndefined()
      expect(await links(id)).toEqual([])
    })
  })
})
