// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { withEmailHash } from "@/test/userRows"

/**
 * 買い物リスト側の書き込みと同期ログ（sync_operations）が 1 つのトランザクションに入っていること、
 * addNewItemToList のカタログの商品の作成とリストへの追加が 1 つのトランザクションに入っていることを、
 * 実 DB で確かめるテスト（#289）
 *
 * 同期ログの INSERT を、使用済みの ID で主キーの違反にして失敗させる（crypto.randomUUID の n 回目を差し替える。
 * リスト・リストのアイテムの ID は router に渡すので、採番するのは同期ログの ID と、addNewItemToList の
 * カタログの商品の ID だけ）
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))

describe.skipIf(!TEST_DB_URL)("買い物リストの書き込みと同期ログのトランザクション（実 DB）", () => {
  const owner = crypto.randomUUID()
  /** 使用済みにしておく同期ログの ID */
  const takenOpId = crypto.randomUUID()

  type Ctx = {
    db: typeof import("@/infrastructure/db/drizzle/client").db
    schema: typeof import("@/infrastructure/db/drizzle/schema")
    drizzle: typeof import("drizzle-orm")
    shopping: typeof import("@/infrastructure/trpc/routers/shopping").shoppingRouter
    catalog: typeof import("@/infrastructure/trpc/routers/catalog").catalogRouter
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
    }
    const { db, schema } = ctx
    await db.insert(schema.users).values(withEmailHash({ id: owner, email: `${owner}@example.com` }))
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
    await db.delete(schema.users).where(drizzle.eq(schema.users.id, owner))
  })

  const shopping = () => ctx.shopping.createCaller({ userId: owner } as never)
  const catalog = () => ctx.catalog.createCaller({ userId: owner } as never)

  /** n 回目（1 始まり）の crypto.randomUUID を使用済みの ID にして、その同期ログの INSERT を失敗させる */
  function failSyncLogAt(n: number) {
    const real = crypto.randomUUID.bind(crypto)
    let calls = 0
    vi.spyOn(crypto, "randomUUID").mockImplementation(
      () => (++calls === n ? takenOpId : real()) as ReturnType<typeof crypto.randomUUID>
    )
  }

  /**
   * 操作が、同期ログ（sync_operations）の主キーの違反で失敗することを確かめる。
   * ほかの場所の失敗で通ってしまわないよう、エラーの cause をたどって制約の名前を見る
   */
  async function expectSyncLogConflict(run: Promise<unknown>) {
    const error = await run.then(
      () => undefined,
      (e: unknown) => e
    )
    expect(error).toBeDefined()
    const names: unknown[] = []
    for (let e: unknown = error; e && typeof e === "object"; e = (e as { cause?: unknown }).cause) {
      names.push((e as { constraint_name?: unknown }).constraint_name)
    }
    expect(names).toContain("sync_operations_pkey")
  }

  /** 行を直接読む（論理削除済みも含む） */
  async function rawList(id: string) {
    const { db, schema, drizzle } = ctx
    const [row] = await db.select().from(schema.shoppingLists).where(drizzle.eq(schema.shoppingLists.id, id))
    return row
  }

  async function rawListItem(id: string) {
    const { db, schema, drizzle } = ctx
    const [row] = await db.select().from(schema.listItems).where(drizzle.eq(schema.listItems.id, id))
    return row
  }

  async function rawItem(id: string) {
    const { db, schema, drizzle } = ctx
    const [row] = await db.select().from(schema.items).where(drizzle.eq(schema.items.id, id))
    return row
  }

  /** 名前が一致する、自分のカタログの商品（論理削除済みも含む） */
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

  /** 名前が重ならないよう、テストごとに別の名前を使う */
  const uniqueName = (label: string) => `${label}-${crypto.randomUUID().slice(0, 8)}`

  async function createCatalogItem(name: string) {
    const id = crypto.randomUUID()
    await catalog().createItem({ id, name, quantity: 1, tagIds: [] })
    return id
  }

  /** リストを作り、カタログの商品からリストのアイテムを 1 つ追加する */
  async function listWithItem(name = uniqueName("牛乳")) {
    const listId = crypto.randomUUID()
    const catalogItemId = await createCatalogItem(name)
    await shopping().createList({ id: listId, name: "週末" })
    const listItemId = crypto.randomUUID()
    await shopping().addItemToList({ id: listItemId, listId, itemId: catalogItemId })
    return { listId, listItemId, catalogItemId }
  }

  /** チェックして買い物を完了した（履歴になった）リスト */
  async function history() {
    const created = await listWithItem()
    await shopping().checkItem({ listItemId: created.listItemId, checked: true })
    await shopping().finishShopping({ listId: created.listId })
    return created
  }

  describe("同期ログが失敗したら、書き込みも残らない", () => {
    it("リストの作成: リストは残らず、同じ ID で作り直せる", async () => {
      const id = crypto.randomUUID()
      failSyncLogAt(1)

      await expectSyncLogConflict(shopping().createList({ id, name: "週末" }))

      expect(await rawList(id)).toBeUndefined()
      expect(await syncLogs(id)).toEqual([])

      vi.restoreAllMocks()
      await shopping().createList({ id, name: "週末" })
      expect(await rawList(id)).toBeDefined()
      expect(await syncLogs(id)).toEqual(["create"])
    })

    it("リストの作成（商品付き）: 商品の同期ログが失敗したら、リストも残らない", async () => {
      const id = crypto.randomUUID()
      const catalogItemId = await createCatalogItem(uniqueName("卵"))
      // 1: リストの同期ログ、2: リストのアイテムの ID、3: リストのアイテムの同期ログ
      failSyncLogAt(3)

      await expectSyncLogConflict(shopping().createList({ id, name: "週末", itemIds: [catalogItemId] }))

      expect(await rawList(id)).toBeUndefined()
      expect(await syncLogs(id)).toEqual([])
    })

    it("リストの更新: 名前は元のまま", async () => {
      const { listId } = await listWithItem()
      failSyncLogAt(1)

      await expectSyncLogConflict(shopping().updateList({ id: listId, name: "平日" }))

      expect((await rawList(listId))?.name).toBe("週末")
    })

    it("リストの削除: リストもリストのアイテムも論理削除されない", async () => {
      const { listId, listItemId } = await listWithItem()
      failSyncLogAt(1)

      await expectSyncLogConflict(shopping().deleteList({ id: listId }))

      expect((await rawList(listId))?.deletedAt).toBeNull()
      expect((await rawListItem(listItemId))?.deletedAt).toBeNull()
    })

    it("リストの削除（カタログの商品も消す）: リストの同期ログが失敗したら、カタログの商品の削除も戻る", async () => {
      const { listId, catalogItemId } = await listWithItem()
      // 1: カタログの商品の同期ログ、2: リストの同期ログ
      failSyncLogAt(2)

      await expectSyncLogConflict(shopping().deleteList({ id: listId, deleteCatalogItems: true }))

      expect((await rawList(listId))?.deletedAt).toBeNull()
      expect((await rawItem(catalogItemId))?.deletedAt).toBeNull()
      expect(await syncLogs(catalogItemId)).toEqual(["create"])
    })

    it("リストへの追加: リストのアイテムは残らない", async () => {
      const { listId } = await listWithItem()
      const catalogItemId = await createCatalogItem(uniqueName("パン"))
      const listItemId = crypto.randomUUID()
      failSyncLogAt(1)

      await expectSyncLogConflict(shopping().addItemToList({ id: listItemId, listId, itemId: catalogItemId }))

      expect(await rawListItem(listItemId)).toBeUndefined()
    })

    it("チェック: checked は元のまま", async () => {
      const { listItemId } = await listWithItem()
      failSyncLogAt(1)

      await expectSyncLogConflict(shopping().checkItem({ listItemId, checked: true }))

      expect((await rawListItem(listItemId))?.checked).toBe(false)
    })

    it("リストから外す: リストのアイテムは論理削除されない", async () => {
      const { listItemId } = await listWithItem()
      failSyncLogAt(1)

      await expectSyncLogConflict(shopping().removeItemFromList({ id: listItemId }))

      expect((await rawListItem(listItemId))?.deletedAt).toBeNull()
    })

    it("買い物の完了: リストは進行中のまま、カタログの商品も未購入のまま", async () => {
      const { listId, listItemId, catalogItemId } = await listWithItem()
      await shopping().checkItem({ listItemId, checked: true })
      // 1: リストの同期ログ、2: カタログの商品の同期ログ。後のほうを失敗させ、カタログの商品の更新も戻ることを見る
      failSyncLogAt(2)

      await expectSyncLogConflict(shopping().finishShopping({ listId }))

      const list = await rawList(listId)
      expect(list?.status).toBe("in_progress")
      expect(list?.purchasedAt).toBeNull()
      expect((await rawItem(catalogItemId))?.purchasedAt).toBeNull()
    })

    it("履歴の取り消し: リストは購入済みのまま、カタログの商品も購入済みのまま", async () => {
      const { listId, catalogItemId } = await history()
      // 1: カタログの商品の同期ログ、2: リストの同期ログ
      failSyncLogAt(2)

      await expectSyncLogConflict(shopping().revertHistory({ historyId: listId }))

      expect((await rawList(listId))?.purchasedAt).not.toBeNull()
      expect((await rawItem(catalogItemId))?.purchasedAt).not.toBeNull()
    })

    it("履歴の削除: リストもカタログの商品も論理削除されない", async () => {
      const { listId, catalogItemId } = await history()
      // 1: カタログの商品の同期ログ、2: リストの同期ログ
      failSyncLogAt(2)

      await expectSyncLogConflict(shopping().deleteHistory({ id: listId }))

      expect((await rawList(listId))?.deletedAt).toBeNull()
      expect((await rawItem(catalogItemId))?.deletedAt).toBeNull()
    })
  })

  describe("addNewItemToList", () => {
    it("リストへの追加の同期ログだけが失敗したら、カタログの商品も残らず、押し直しても 1 つだけ", async () => {
      const { listId } = await listWithItem()
      const name = uniqueName("豆腐")
      const listItemId = crypto.randomUUID()
      // 1: カタログの商品の ID、2: カタログの商品の同期ログ、3: リストのアイテムの同期ログ
      failSyncLogAt(3)

      await expectSyncLogConflict(shopping().addNewItemToList({ id: listItemId, listId, name }))

      expect(await catalogItemsNamed(name)).toEqual([])
      expect(await rawListItem(listItemId)).toBeUndefined()

      vi.restoreAllMocks()
      await shopping().addNewItemToList({ id: listItemId, listId, name })

      expect(await catalogItemsNamed(name)).toHaveLength(1)
      expect(await rawListItem(listItemId)).toBeDefined()
    })

    it("成功すれば、カタログの商品とリストのアイテムと、それぞれの同期ログが残る", async () => {
      const { listId } = await listWithItem()
      const name = uniqueName("納豆")
      const listItemId = crypto.randomUUID()

      await shopping().addNewItemToList({ id: listItemId, listId, name })

      const [item] = await catalogItemsNamed(name)
      expect(item).toBeDefined()
      expect(await syncLogs(item.id)).toEqual(["create"])
      expect(await syncLogs(listItemId)).toEqual(["create"])
    })
  })

  it("同期ログが成功すれば、書き込みと同期ログが両方残る", async () => {
    const { listId, listItemId, catalogItemId } = await listWithItem()
    await shopping().updateList({ id: listId, name: "平日" })
    await shopping().checkItem({ listItemId, checked: true })
    await shopping().finishShopping({ listId })
    await shopping().revertHistory({ historyId: listId })
    await shopping().deleteList({ id: listId, deleteCatalogItems: true })

    expect((await rawList(listId))?.deletedAt).not.toBeNull()
    expect(await syncLogs(listId)).toEqual(["create", "delete", "update", "update", "update"])
    expect(await syncLogs(listItemId)).toEqual(["create", "update"])
    expect(await syncLogs(catalogItemId)).toEqual(["create", "delete", "update", "update"])
  })
})
