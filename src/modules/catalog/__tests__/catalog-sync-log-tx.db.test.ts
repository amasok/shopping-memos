// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { withEmailHash } from "@/test/userRows"

/**
 * 商品・タグの書き込みと同期ログ（sync_operations）が 1 つのトランザクションに入っていること、
 * 重なった tagIds で作成・更新が通ることを、実 DB で確かめるテスト（#285）
 *
 * 同期ログの INSERT を、使用済みの ID で主キーの違反にして失敗させる（crypto.randomUUID の 1 回目を差し替える。
 * router に商品の ID を渡すので、サービスの中で採番するのは同期ログの ID だけ）
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))

describe.skipIf(!TEST_DB_URL)("商品・タグの書き込みと同期ログのトランザクション（実 DB）", () => {
  const owner = crypto.randomUUID()
  const tagA = crypto.randomUUID()
  const tagB = crypto.randomUUID()
  /** 使用済みにしておく同期ログの ID */
  const takenOpId = crypto.randomUUID()

  type Ctx = {
    db: typeof import("@/infrastructure/db/drizzle/client").db
    schema: typeof import("@/infrastructure/db/drizzle/schema")
    drizzle: typeof import("drizzle-orm")
    catalog: typeof import("@/infrastructure/trpc/routers/catalog").catalogRouter
  }
  let ctx: Ctx

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    ctx = {
      db: (await import("@/infrastructure/db/drizzle/client")).db,
      schema: await import("@/infrastructure/db/drizzle/schema"),
      drizzle: await import("drizzle-orm"),
      catalog: (await import("@/infrastructure/trpc/routers/catalog")).catalogRouter,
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

  /** 次の同期ログの INSERT を、使用済みの ID で失敗させる */
  function failNextSyncLog() {
    vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(takenOpId as ReturnType<typeof crypto.randomUUID>)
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
  async function rawItem(itemId: string) {
    const { db, schema, drizzle } = ctx
    const [row] = await db.select().from(schema.items).where(drizzle.eq(schema.items.id, itemId))
    return row
  }

  async function rawTag(tagId: string) {
    const { db, schema, drizzle } = ctx
    const [row] = await db.select().from(schema.tags).where(drizzle.eq(schema.tags.id, tagId))
    return row
  }

  async function linkedTagIds(itemId: string) {
    const { db, schema, drizzle } = ctx
    const rows = await db
      .select({ tagId: schema.itemTags.tagId })
      .from(schema.itemTags)
      .where(drizzle.eq(schema.itemTags.itemId, itemId))
    return rows.map((r) => r.tagId).sort()
  }

  async function syncLogs(entityId: string) {
    const { db, schema, drizzle } = ctx
    const rows = await db
      .select({ operation: schema.syncOperations.operation })
      .from(schema.syncOperations)
      .where(drizzle.eq(schema.syncOperations.entityId, entityId))
    return rows.map((r) => r.operation)
  }

  async function createItem(id: string, tagIds: string[] = [tagA]) {
    await catalog().createItem({ id, name: "牛乳", quantity: 1, tagIds })
  }

  describe("同期ログが失敗したら、書き込みも残らない", () => {
    it("作成: 商品もタグの関連も残らず、同じ ID で作り直せる", async () => {
      const id = crypto.randomUUID()
      failNextSyncLog()

      await expectSyncLogConflict(createItem(id))

      expect(await rawItem(id)).toBeUndefined()
      expect(await linkedTagIds(id)).toEqual([])
      expect(await syncLogs(id)).toEqual([])

      await createItem(id)
      expect(await rawItem(id)).toBeDefined()
      expect(await linkedTagIds(id)).toEqual([tagA])
      expect(await syncLogs(id)).toEqual(["create"])
    })

    it("更新: 名前もタグも元のまま", async () => {
      const id = crypto.randomUUID()
      await createItem(id)
      failNextSyncLog()

      await expectSyncLogConflict(catalog().updateItem({ id, name: "豆乳", tagIds: [tagB] }))

      expect((await rawItem(id))?.name).toBe("牛乳")
      expect(await linkedTagIds(id)).toEqual([tagA])
      expect(await syncLogs(id)).toEqual(["create"])
    })

    it("削除: 論理削除されず、タグの関連も残る", async () => {
      const id = crypto.randomUUID()
      await createItem(id)
      failNextSyncLog()

      await expectSyncLogConflict(catalog().deleteItem({ id }))

      expect((await rawItem(id))?.deletedAt).toBeNull()
      expect(await linkedTagIds(id)).toEqual([tagA])
    })

    it("購入済みにする: purchasedAt は null のまま", async () => {
      const id = crypto.randomUUID()
      await createItem(id)
      failNextSyncLog()

      await expectSyncLogConflict(catalog().markItemAsPurchased({ id }))

      expect((await rawItem(id))?.purchasedAt).toBeNull()
    })

    it("未購入に戻す: purchasedAt は残る", async () => {
      const id = crypto.randomUUID()
      await createItem(id)
      await catalog().markItemAsPurchased({ id })
      failNextSyncLog()

      await expectSyncLogConflict(catalog().markItemAsUnpurchased({ id }))

      expect((await rawItem(id))?.purchasedAt).not.toBeNull()
    })

    it("タグの作成・更新・削除: どれも残らない", async () => {
      const id = crypto.randomUUID()
      failNextSyncLog()
      await expectSyncLogConflict(catalog().createTag({ id, name: "冷凍" }))
      expect(await rawTag(id)).toBeUndefined()

      await catalog().createTag({ id, name: "冷凍" })
      failNextSyncLog()
      await expectSyncLogConflict(catalog().updateTag({ id, name: "冷蔵" }))
      expect((await rawTag(id))?.name).toBe("冷凍")

      failNextSyncLog()
      await expectSyncLogConflict(catalog().deleteTag({ id }))
      expect((await rawTag(id))?.deletedAt).toBeNull()
      expect(await syncLogs(id)).toEqual(["create"])
    })
  })

  it("同期ログが成功すれば、書き込みと同期ログが両方残る", async () => {
    const id = crypto.randomUUID()
    await createItem(id)
    await catalog().updateItem({ id, name: "豆乳" })
    await catalog().markItemAsPurchased({ id })
    await catalog().markItemAsUnpurchased({ id })
    await catalog().deleteItem({ id })

    expect((await rawItem(id))?.deletedAt).not.toBeNull()
    expect((await syncLogs(id)).sort()).toEqual(["create", "delete", "update", "update", "update"])
  })

  describe("重なった tagIds", () => {
    it("作成: [t, t] で通り、関連は 1 つ", async () => {
      const id = crypto.randomUUID()

      await createItem(id, [tagA, tagA])

      expect(await linkedTagIds(id)).toEqual([tagA])
    })

    it("更新: [t, t, u] で通り、関連は t と u の 1 つずつ", async () => {
      const id = crypto.randomUUID()
      await createItem(id, [])

      await catalog().updateItem({ id, tagIds: [tagA, tagA, tagB] })

      expect(await linkedTagIds(id)).toEqual([tagA, tagB].sort())
    })
  })
})
