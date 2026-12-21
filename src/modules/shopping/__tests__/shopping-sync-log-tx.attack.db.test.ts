// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { withEmailHash } from "@/test/userRows"

/**
 * #289 を壊しにいく実 DB のテスト（shopping-sync-log-tx.db.test.ts で漏れている経路）。
 * - createList の tagIds 経由・複数の商品の途中の同期ログ・グループのリスト
 * - deleteHistory の複数のカタログの商品の途中の同期ログ
 * - finishShopping の先頭の同期ログ
 * - addNewItemToList の、同期ログ以外の失敗（リストのアイテムの INSERT 自体の失敗）
 *
 * DB_TEST_URL があるときだけ流す。流し方: npm run test:db -- shopping-sync-log-tx
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))

describe.skipIf(!TEST_DB_URL)("#289 買い物リストの書き込みと同期ログ: 攻撃（実 DB）", () => {
  const owner = crypto.randomUUID()
  const group = crypto.randomUUID()
  const tag = crypto.randomUUID()
  const takenOpId = crypto.randomUUID()

  type Ctx = {
    db: typeof import("@/infrastructure/db/drizzle/client").db
    schema: typeof import("@/infrastructure/db/drizzle/schema")
    drizzle: typeof import("drizzle-orm")
    shopping: typeof import("@/infrastructure/trpc/routers/shopping").shoppingRouter
    catalog: typeof import("@/infrastructure/trpc/routers/catalog").catalogRouter
    listRepo: typeof import("@/modules/shopping/infrastructure/repositories/DrizzleShoppingListRepository").shoppingListRepository
  }
  let ctx: Ctx

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    ctx = {
      db: (await import("@/infrastructure/db/drizzle/client")).db,
      schema: await import("@/infrastructure/db/drizzle/schema"),
      drizzle: await import("drizzle-orm"),
      shopping: (await import("@/infrastructure/trpc/routers/shopping")).shoppingRouter,
      catalog: (await import("@/infrastructure/trpc/routers/catalog")).catalogRouter,
      listRepo: (await import("@/modules/shopping/infrastructure/repositories/DrizzleShoppingListRepository"))
        .shoppingListRepository,
    }
    const { db, schema } = ctx
    await db.insert(schema.users).values(withEmailHash({ id: owner, email: `${owner}@example.com` }))
    await db.insert(schema.groups).values({
      id: group,
      name: "g",
      inviteCode: group.slice(0, 8).toUpperCase(),
    })
    await db.insert(schema.groupMembers).values({ id: crypto.randomUUID(), groupId: group, userId: owner })
    await db.insert(schema.tags).values({ id: tag, name: "食品", userId: owner })
    await db.insert(schema.syncOperations).values({
      id: takenOpId,
      userId: owner,
      entity: "list",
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
    await db.delete(schema.shoppingLists).where(drizzle.eq(schema.shoppingLists.userId, owner))
    await db.delete(schema.items).where(drizzle.eq(schema.items.userId, owner))
    await db.delete(schema.groups).where(drizzle.eq(schema.groups.id, group))
    await db.delete(schema.tags).where(drizzle.eq(schema.tags.id, tag))
    await db.delete(schema.users).where(drizzle.eq(schema.users.id, owner))
  })

  const shopping = () => ctx.shopping.createCaller({ userId: owner } as never)
  const catalog = () => ctx.catalog.createCaller({ userId: owner } as never)
  const uniqueName = (label: string) => `${label}-${crypto.randomUUID().slice(0, 8)}`

  /** n 回目（1 始まり）の crypto.randomUUID を使用済みの ID にして、その同期ログの INSERT を失敗させる */
  function failSyncLogAt(n: number) {
    const real = crypto.randomUUID.bind(crypto)
    let calls = 0
    vi.spyOn(crypto, "randomUUID").mockImplementation(
      () => (++calls === n ? takenOpId : real()) as ReturnType<typeof crypto.randomUUID>
    )
  }

  async function expectFails(run: Promise<unknown>) {
    const error = await run.then(
      () => undefined,
      (e: unknown) => e
    )
    expect(error).toBeDefined()
    return error
  }

  /** 同期ログの主キーの違反で失敗したこと（ほかの失敗で通らないように） */
  async function expectSyncLogConflict(run: Promise<unknown>) {
    const error = await expectFails(run)
    const names: unknown[] = []
    for (let e: unknown = error; e && typeof e === "object"; e = (e as { cause?: unknown }).cause) {
      names.push((e as { constraint_name?: unknown }).constraint_name)
    }
    expect(names).toContain("sync_operations_pkey")
  }

  async function rawList(id: string) {
    const { db, schema, drizzle } = ctx
    const [row] = await db.select().from(schema.shoppingLists).where(drizzle.eq(schema.shoppingLists.id, id))
    return row
  }
  async function listItemsOf(listId: string) {
    const { db, schema, drizzle } = ctx
    return db.select().from(schema.listItems).where(drizzle.eq(schema.listItems.listId, listId))
  }
  async function rawItem(id: string) {
    const { db, schema, drizzle } = ctx
    const [row] = await db.select().from(schema.items).where(drizzle.eq(schema.items.id, id))
    return row
  }
  async function catalogItemsNamed(name: string) {
    const { db, schema, drizzle } = ctx
    // 名前は暗号化されるので、読んでから比べる（#297）
    const rows = await db.select().from(schema.items).where(drizzle.eq(schema.items.userId, owner))
    return rows.filter((r) => r.name === name)
  }
  async function syncLogs(entityId: string) {
    const { db, schema, drizzle } = ctx
    const rows = await db
      .select({ operation: schema.syncOperations.operation })
      .from(schema.syncOperations)
      .where(drizzle.eq(schema.syncOperations.entityId, entityId))
    return rows.map((r) => r.operation).sort()
  }

  async function createCatalogItem(name: string, groupId?: string, tagIds: string[] = []) {
    const id = crypto.randomUUID()
    await catalog().createItem({ id, name, quantity: 1, tagIds, groupId })
    return id
  }

  /** 商品 n 個のリストを作り、全部チェックして買い物を完了する */
  async function history(count: number) {
    const listId = crypto.randomUUID()
    await shopping().createList({ id: listId, name: "週末" })
    const catalogItemIds: string[] = []
    const listItemIds: string[] = []
    for (let i = 0; i < count; i++) {
      const cid = await createCatalogItem(uniqueName("商品"))
      const lid = crypto.randomUUID()
      await shopping().addItemToList({ id: lid, listId, itemId: cid })
      await shopping().checkItem({ listItemId: lid, checked: true })
      catalogItemIds.push(cid)
      listItemIds.push(lid)
    }
    await shopping().finishShopping({ listId })
    return { listId, catalogItemIds, listItemIds }
  }

  describe("createList", () => {
    it("tagIds 経由で追加する商品の同期ログが失敗したら、リストも商品も残らない", async () => {
      const id = crypto.randomUUID()
      await createCatalogItem(uniqueName("タグ付き"), undefined, [tag])
      // 1: リストの同期ログ、2: リストのアイテムの ID、3: リストのアイテムの同期ログ
      failSyncLogAt(3)

      await expectSyncLogConflict(shopping().createList({ id, name: "週末", tagIds: [tag] }))

      expect(await rawList(id)).toBeUndefined()
      expect(await listItemsOf(id)).toEqual([])
      expect(await syncLogs(id)).toEqual([])
    })

    it("2 つ目の商品の同期ログが失敗したら、1 つ目の商品もリストも残らない", async () => {
      const id = crypto.randomUUID()
      const a = await createCatalogItem(uniqueName("a"))
      const b = await createCatalogItem(uniqueName("b"))
      // 1: リスト、2: 商品 a の ID、3: 商品 a の同期ログ、4: 商品 b の ID、5: 商品 b の同期ログ
      failSyncLogAt(5)

      await expectSyncLogConflict(shopping().createList({ id, name: "週末", itemIds: [a, b] }))

      expect(await rawList(id)).toBeUndefined()
      expect(await listItemsOf(id)).toEqual([])
    })

    it("itemIds と tagIds の両方: 最後の商品の同期ログが失敗したら全部戻り、押し直せる", async () => {
      const id = crypto.randomUUID()
      const a = await createCatalogItem(uniqueName("a"))
      await createCatalogItem(uniqueName("t"), undefined, [tag])
      // 1: リスト、2・3: 商品 a、4・5: タグの商品
      failSyncLogAt(5)

      await expectSyncLogConflict(
        shopping().createList({
          id,
          name: "週末",
          itemIds: [a],
          tagIds: [tag],
        })
      )
      expect(await rawList(id)).toBeUndefined()
      expect(await listItemsOf(id)).toEqual([])

      vi.restoreAllMocks()
      await shopping().createList({
        id,
        name: "週末",
        itemIds: [a],
        tagIds: [tag],
      })
      expect((await listItemsOf(id)).length).toBeGreaterThanOrEqual(2)
    })

    it("グループのリスト: 商品の同期ログが失敗したら、リストも残らない", async () => {
      const id = crypto.randomUUID()
      const a = await createCatalogItem(uniqueName("g"), group)
      failSyncLogAt(3)

      await expectSyncLogConflict(
        shopping().createList({
          id,
          name: "家族",
          groupId: group,
          itemIds: [a],
        })
      )

      expect(await rawList(id)).toBeUndefined()
      expect(await listItemsOf(id)).toEqual([])
    })

    it("グループのリスト: 成功すれば商品付きで残る", async () => {
      const id = crypto.randomUUID()
      const a = await createCatalogItem(uniqueName("g"), group)

      await shopping().createList({
        id,
        name: "家族",
        groupId: group,
        itemIds: [a],
      })

      expect((await rawList(id))?.groupId).toBe(group)
      expect(await listItemsOf(id)).toHaveLength(1)
    })
  })

  describe("deleteHistory", () => {
    it("複数のカタログの商品の途中の同期ログが失敗したら、全部の商品もリストも消えない", async () => {
      const { listId, catalogItemIds, listItemIds } = await history(3)
      // 1: 商品 1 の同期ログ、2: 商品 2 の同期ログ（失敗させる）、3: 商品 3、4: リスト
      failSyncLogAt(2)

      await expectSyncLogConflict(shopping().deleteHistory({ id: listId }))

      expect((await rawList(listId))?.deletedAt).toBeNull()
      for (const id of catalogItemIds) expect((await rawItem(id))?.deletedAt).toBeNull()
      for (const lid of listItemIds) {
        expect((await listItemsOf(listId)).find((r) => r.id === lid)?.deletedAt).toBeNull()
      }
    })

    it("成功すれば商品ごと・リストの同期ログが残る", async () => {
      const { listId, catalogItemIds } = await history(2)

      await shopping().deleteHistory({ id: listId })

      expect((await rawList(listId))?.deletedAt).not.toBeNull()
      for (const id of catalogItemIds) {
        expect((await rawItem(id))?.deletedAt).not.toBeNull()
        expect(await syncLogs(id)).toContain("delete")
      }
      expect(await syncLogs(listId)).toContain("delete")
    })
  })

  describe("finishShopping", () => {
    it("先頭（リスト）の同期ログが失敗したら、リストも商品も購入済みにならない", async () => {
      const listId = crypto.randomUUID()
      await shopping().createList({ id: listId, name: "週末" })
      const cid = await createCatalogItem(uniqueName("x"))
      const lid = crypto.randomUUID()
      await shopping().addItemToList({ id: lid, listId, itemId: cid })
      await shopping().checkItem({ listItemId: lid, checked: true })
      failSyncLogAt(1)

      await expectSyncLogConflict(shopping().finishShopping({ listId }))

      const list = await rawList(listId)
      expect(list?.status).toBe("in_progress")
      expect(list?.purchasedAt).toBeNull()
      expect((await rawItem(cid))?.purchasedAt).toBeNull()

      vi.restoreAllMocks()
      await shopping().finishShopping({ listId })
      expect((await rawItem(cid))?.purchasedAt).not.toBeNull()
    })
  })

  describe("addNewItemToList: 同期ログ以外の失敗", () => {
    it("リストのアイテムの INSERT 自体が失敗したら、カタログの商品も残らず、押し直しても 1 つだけ", async () => {
      const listId = crypto.randomUUID()
      await shopping().createList({ id: listId, name: "週末" })
      const name = uniqueName("豆腐")
      const listItemId = crypto.randomUUID()
      // 事前確認のあとで、リストのアイテムの INSERT だけが FK 違反で失敗する状況を作る
      const original = ctx.listRepo.addItem.bind(ctx.listRepo)
      vi.spyOn(ctx.listRepo, "addItem").mockImplementationOnce((input, executor) =>
        original({ ...input, listId: crypto.randomUUID() }, executor)
      )

      await expectFails(
        shopping().addNewItemToList({
          id: listItemId,
          listId,
          name,
          tagIds: [tag],
        })
      )

      expect(await catalogItemsNamed(name)).toEqual([])
      expect(await listItemsOf(listId)).toEqual([])
      vi.restoreAllMocks()
      await shopping().addNewItemToList({
        id: listItemId,
        listId,
        name,
        tagIds: [tag],
      })
      expect(await catalogItemsNamed(name)).toHaveLength(1)
    })

    it("カタログの商品の同期ログが失敗したら、リストのアイテムも残らない", async () => {
      const listId = crypto.randomUUID()
      await shopping().createList({ id: listId, name: "週末" })
      const name = uniqueName("牛乳")
      const listItemId = crypto.randomUUID()
      // 1: カタログの商品の ID、2: カタログの商品の同期ログ
      failSyncLogAt(2)

      await expectSyncLogConflict(shopping().addNewItemToList({ id: listItemId, listId, name }))

      expect(await catalogItemsNamed(name)).toEqual([])
      expect(await listItemsOf(listId)).toEqual([])
    })

    it("グループのリスト: 後半が失敗したらグループのカタログの商品も残らない", async () => {
      const listId = crypto.randomUUID()
      await shopping().createList({
        id: listId,
        name: "家族",
        groupId: group,
      })
      const name = uniqueName("米")
      // 1: カタログの商品の ID、2: その同期ログ、3: リストのアイテムの ID、4: その同期ログ
      failSyncLogAt(4)

      await expectSyncLogConflict(shopping().addNewItemToList({ listId, name }))

      expect(await catalogItemsNamed(name)).toEqual([])
    })
  })
})
