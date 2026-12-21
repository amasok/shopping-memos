// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { withEmailHash } from "@/test/userRows"

/**
 * 商品の作成で、商品の INSERT とタグの関連付けが 1 つのトランザクションに入っていることを、
 * 実 DB で確かめるテスト（#279）。タグの関連付けだけが失敗したとき、タグのない商品が残らないこと
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))

describe.skipIf(!TEST_DB_URL)("商品の作成とタグの関連付けのトランザクション（実 DB）", () => {
  const owner = crypto.randomUUID()
  const stranger = crypto.randomUUID()
  const ownTag = crypto.randomUUID()
  const strangerTag = crypto.randomUUID()

  type Ctx = {
    db: typeof import("@/infrastructure/db/drizzle/client").db
    schema: typeof import("@/infrastructure/db/drizzle/schema")
    drizzle: typeof import("drizzle-orm")
    items: typeof import("@/modules/catalog/infrastructure/repositories/DrizzleItemRepository").itemRepository
    catalog: typeof import("@/infrastructure/trpc/routers/catalog").catalogRouter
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
    }
    const { db, schema } = ctx
    await db.insert(schema.users).values(withEmailHash([owner, stranger].map((u) => ({ id: u, email: `${u}@example.com` }))))
    await db.insert(schema.tags).values([
      { id: ownTag, name: "食品", userId: owner },
      { id: strangerTag, name: "他人のタグ", userId: stranger },
    ])
  })

  afterAll(async () => {
    if (!ctx) return
    const { db, schema, drizzle } = ctx
    await db.delete(schema.syncOperations).where(drizzle.inArray(schema.syncOperations.userId, [owner, stranger]))
    await db.delete(schema.users).where(drizzle.inArray(schema.users.id, [owner, stranger]))
  })

  const catalogAs = (userId: string) => ctx.catalog.createCaller({ userId } as never)

  /** 行を直接読む（論理削除済みも含む） */
  async function rawItem(itemId: string) {
    const { db, schema, drizzle } = ctx
    const [row] = await db.select().from(schema.items).where(drizzle.eq(schema.items.id, itemId))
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

  function input(id: string, tagIds: string[]) {
    return { id, name: "牛乳", quantity: 1, userId: owner, tagIds }
  }

  it("タグの関連付けが外部キーの違反で失敗したら、商品も残らない", async () => {
    const id = crypto.randomUUID()

    await expect(ctx.items.create(input(id, [ownTag, crypto.randomUUID()]))).rejects.toThrow()

    expect(await rawItem(id)).toBeUndefined()
    expect(await linkedTagIds(id)).toEqual([])
  })

  it("タグの関連付けが失敗したあと、同じ ID で作り直すとタグ付きで作られる", async () => {
    const id = crypto.randomUUID()
    await expect(ctx.items.create(input(id, [crypto.randomUUID()]))).rejects.toThrow()

    const created = await ctx.items.create(input(id, [ownTag]))

    expect(created.id).toBe(id)
    expect(await linkedTagIds(id)).toEqual([ownTag])
  })

  it("タグの関連付けが成功すれば、商品とタグの関連が両方残る", async () => {
    const id = crypto.randomUUID()

    await ctx.items.create(input(id, [ownTag]))

    expect((await rawItem(id))?.name).toBe("牛乳")
    expect(await linkedTagIds(id)).toEqual([ownTag])
  })

  it("タグなしの作成は、商品だけが作られる", async () => {
    const id = crypto.randomUUID()

    await ctx.items.create(input(id, []))

    expect(await rawItem(id)).toBeDefined()
    expect(await linkedTagIds(id)).toEqual([])
  })

  it("ID が使用済みなら、重複のエラーになり、元の商品のタグは変わらない", async () => {
    const id = crypto.randomUUID()
    await ctx.items.create(input(id, [ownTag]))

    await expect(ctx.items.create(input(id, []))).rejects.toThrow("このアイテムの ID はすでに使われています")

    expect(await linkedTagIds(id)).toEqual([ownTag])
  })

  it("ほかの人のタグを付けた作成は、スコープの確かめで断られ、商品は残らない", async () => {
    const id = crypto.randomUUID()

    await expect(
      catalogAs(owner).createItem({ id, name: "牛乳", quantity: 1, tagIds: [strangerTag] })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })

    expect(await rawItem(id)).toBeUndefined()
    expect(await linkedTagIds(id)).toEqual([])
  })

  it("存在しないタグを付けた作成は、router でも断られ、商品は残らない", async () => {
    const id = crypto.randomUUID()

    await expect(
      catalogAs(owner).createItem({ id, name: "牛乳", quantity: 1, tagIds: [crypto.randomUUID()] })
    ).rejects.toThrow()

    expect(await rawItem(id)).toBeUndefined()
  })

  it("更新でタグの付け替えが失敗したら、名前の変更も元のタグも元に戻る", async () => {
    const id = crypto.randomUUID()
    await ctx.items.create(input(id, [ownTag]))

    await expect(
      ctx.items.update({ id, name: "豆乳", tagIds: [crypto.randomUUID()] }, owner)
    ).rejects.toThrow()

    expect((await rawItem(id))?.name).toBe("牛乳")
    expect(await linkedTagIds(id)).toEqual([ownTag])
  })
})
