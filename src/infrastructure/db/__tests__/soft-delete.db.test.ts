// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { withEmailHash } from "@/test/userRows"

/**
 * 論理削除・同期用の列の更新・削除の WHERE のスコープ（#62 O3b）を、実 DB で確かめるテスト
 * （作成・更新は sync.push だけになった（#62 O11）。sync.push 経由の作成・更新は sync-push.db.test.ts で確かめる）
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const OLD = new Date("2026-01-01T00:00:00Z")

describe.skipIf(!TEST_DB_URL)("論理削除と同期用の列（実 DB）", () => {
  const run = Math.random().toString(36).slice(2, 10)
  const id = (name: string) => `sd-${run}-${name}`
  const owner = id("owner")
  const stranger = id("stranger")
  const group = id("group")

  /** repository の削除を、1 つのトランザクションで流す */
  type Remove = (id: string, actorUserId: string) => Promise<void>

  type Ctx = {
    db: typeof import("@/infrastructure/db/drizzle/client").db
    schema: typeof import("@/infrastructure/db/drizzle/schema")
    drizzle: typeof import("drizzle-orm")
    errors: typeof import("@/infrastructure/db/errors")
    items: { delete: Remove }
    tags: {
      delete: Remove
      findMany: typeof import("@/modules/catalog/infrastructure/repositories/DrizzleTagRepository").tagRepository.findMany
    }
    lists: { delete: Remove; removeItem: Remove }
    scope: typeof import("@/modules/shopping/application/services/catalogItemScope")
    areTagsInScope: typeof import("@/modules/catalog/application/services/ownership").areTagsInScope
    entityAccess: typeof import("@/modules/sync/infrastructure/entityAccess")
    merge: typeof import("@/modules/sync/application/services/DataMergeService").dataMergeService
  }
  let ctx: Ctx

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    const { db: client } = await import("@/infrastructure/db/drizzle/client")
    const { itemRepository } = await import("@/modules/catalog/infrastructure/repositories/DrizzleItemRepository")
    const { tagRepository } = await import("@/modules/catalog/infrastructure/repositories/DrizzleTagRepository")
    const { shoppingListRepository } = await import(
      "@/modules/shopping/infrastructure/repositories/DrizzleShoppingListRepository"
    )
    ctx = {
      db: client,
      schema: await import("@/infrastructure/db/drizzle/schema"),
      drizzle: await import("drizzle-orm"),
      errors: await import("@/infrastructure/db/errors"),
      items: { delete: (rowId, actor) => client.transaction((tx) => itemRepository.delete(rowId, actor, tx)) },
      tags: {
        delete: (rowId, actor) => client.transaction((tx) => tagRepository.delete(rowId, actor, tx)),
        findMany: tagRepository.findMany.bind(tagRepository),
      },
      lists: {
        delete: (rowId, actor) => client.transaction((tx) => shoppingListRepository.delete(rowId, actor, tx)),
        removeItem: (rowId, actor) => client.transaction((tx) => shoppingListRepository.removeItem(rowId, actor, tx)),
      },
      scope: await import("@/modules/shopping/application/services/catalogItemScope"),
      areTagsInScope: (await import("@/modules/catalog/application/services/ownership")).areTagsInScope,
      entityAccess: await import("@/modules/sync/infrastructure/entityAccess"),
      merge: (await import("@/modules/sync/application/services/DataMergeService")).dataMergeService,
    }
    const { db, schema } = ctx
    await db
      .insert(schema.users)
      .values(withEmailHash([owner, stranger].map((u) => ({ id: u, email: `${u}@example.com` }))))
    await db.insert(schema.groups).values({ id: group, name: "g" })
    await db.insert(schema.groupMembers).values({ id: id("gm"), groupId: group, userId: owner })
  })

  afterAll(async () => {
    if (!ctx) return
    const { db, schema, drizzle } = ctx
    await db.delete(schema.users).where(drizzle.inArray(schema.users.id, [owner, stranger]))
    await db.delete(schema.groups).where(drizzle.eq(schema.groups.id, group))
  })

  /** 行を直接読む（論理削除済みも含む） */
  async function rawItem(itemId: string) {
    const { db, schema, drizzle } = ctx
    const [row] = await db.select().from(schema.items).where(drizzle.eq(schema.items.id, itemId))
    return row
  }

  async function rawTagLinks(itemId: string) {
    const { db, schema, drizzle } = ctx
    return db.select().from(schema.itemTags).where(drizzle.eq(schema.itemTags.itemId, itemId))
  }

  /** updated_at を過去にしておく（更新で now() になったことを確かめるため） */
  async function ageItem(itemId: string) {
    const { db, schema, drizzle } = ctx
    await db.update(schema.items).set({ updatedAt: OLD }).where(drizzle.eq(schema.items.id, itemId))
  }

  async function newTag(name: string, groupId?: string) {
    const { db, schema } = ctx
    const [tag] = await db
      .insert(schema.tags)
      .values({ id: id(`tag-${name}`), name, userId: owner, groupId: groupId ?? null })
      .returning()
    return tag
  }

  async function newItem(name: string, tagIds: string[] = [], groupId?: string) {
    const { db, schema } = ctx
    const [item] = await db
      .insert(schema.items)
      .values({ id: id(`item-${name}`), name, quantity: 1, userId: owner, groupId: groupId ?? null })
      .returning()
    if (tagIds.length > 0) await db.insert(schema.itemTags).values(tagIds.map((tagId) => ({ itemId: item.id, tagId })))
    return item
  }

  async function newList(name: string) {
    const { db, schema } = ctx
    const [list] = await db
      .insert(schema.shoppingLists)
      .values({ id: id(`list-${name}`), name, userId: owner })
      .returning()
    const [a, b] = await db
      .insert(schema.listItems)
      .values([
        { id: id(`li-${name}-a`), listId: list.id, name: "a", quantity: 1 },
        { id: id(`li-${name}-b`), listId: list.id, name: "b", quantity: 1 },
      ])
      .returning()
    return { list, a, b }
  }

  async function rawListItem(listItemId: string) {
    const { db, schema, drizzle } = ctx
    const [row] = await db.select().from(schema.listItems).where(drizzle.eq(schema.listItems.id, listItemId))
    return row
  }

  async function rawList(listId: string) {
    const { db, schema, drizzle } = ctx
    const [row] = await db.select().from(schema.shoppingLists).where(drizzle.eq(schema.shoppingLists.id, listId))
    return row
  }

  describe("アイテム", () => {
    it("スコープ外のユーザーは削除できず（RowNotFoundError）、行は変わらない", async () => {
      const item = await newItem("scoped")
      await expect(ctx.items.delete(item.id, stranger)).rejects.toBeInstanceOf(ctx.errors.RowNotFoundError)
      expect((await rawItem(item.id)).deletedAt).toBeNull()
    })

    it("削除は論理削除になり、タグの関連は消え、アクセス判定の対象から外れる", async () => {
      const tag = await newTag("for-deleted-item")
      const item = await newItem("delete", [tag.id])
      await ageItem(item.id)

      await ctx.items.delete(item.id, owner)

      const row = await rawItem(item.id)
      expect(row.deletedAt).not.toBeNull()
      expect(row.updatedAt.getTime()).toBeGreaterThan(OLD.getTime())
      expect(await rawTagLinks(item.id)).toEqual([])
      expect(await ctx.entityAccess.findEntityScope(ctx.db, "item", item.id)).toBeNull()
    })

    it("削除済みのアイテムは再削除できない", async () => {
      const item = await newItem("deleted-twice")
      await ctx.items.delete(item.id, owner)
      await expect(ctx.items.delete(item.id, owner)).rejects.toBeInstanceOf(ctx.errors.RowNotFoundError)
    })
  })

  describe("タグ", () => {
    it("削除は論理削除になり、関連を外したアイテムの updated_at と tagIds のキーが更新される", async () => {
      const tag = await newTag("delete")
      const item = await newItem("tagged", [tag.id])
      await ageItem(item.id)

      await ctx.tags.delete(tag.id, owner)

      const tagsListed = await ctx.tags.findMany({ userId: owner })
      expect(tagsListed.map((t) => t.id)).not.toContain(tag.id)
      expect(await rawTagLinks(item.id)).toEqual([])
      const row = await rawItem(item.id)
      expect(row.updatedAt.getTime()).toBeGreaterThan(OLD.getTime())
      expect(row.fieldModifiedAt.tagIds).toMatch(ISO_MS)
    })

    it("削除済みのタグはスコープ内のタグとして扱わない", async () => {
      const tag = await newTag("deleted-scope")
      await ctx.tags.delete(tag.id, owner)
      expect(await ctx.areTagsInScope([tag.id], { userId: owner, groupId: null })).toBe(false)
    })

    it("スコープ外のユーザーはタグを削除できない", async () => {
      const tag = await newTag("scoped")
      await expect(ctx.tags.delete(tag.id, stranger)).rejects.toBeInstanceOf(ctx.errors.RowNotFoundError)
      expect((await ctx.tags.findMany({ userId: owner })).map((t) => t.id)).toContain(tag.id)
    })

    it("使用数は削除済みのアイテムを数えない", async () => {
      const tag = await newTag("usage")
      await newItem("usage-live", [tag.id])
      const gone = await newItem("usage-gone", [tag.id])
      await ctx.items.delete(gone.id, owner)
      const found = (await ctx.tags.findMany({ userId: owner })).find((t) => t.id === tag.id)
      expect(found?.usageCount).toBe(1)
    })

    it("削除したものと同じ名前で作り直すと、一覧には新しいものだけが出る", async () => {
      const oldTag = await newTag("作り直しタグ-old")
      await ctx.tags.delete(oldTag.id, owner)
      const { db, schema } = ctx
      const [fresh] = await db
        .insert(schema.tags)
        .values({ id: id("re-tag-new"), name: oldTag.name, userId: owner })
        .returning()

      const listed = (await ctx.tags.findMany({ userId: owner })).filter((t) => t.name === oldTag.name)
      expect(listed.map((t) => t.id)).toEqual([fresh.id])
    })
  })

  describe("リスト", () => {
    it("削除はリストとリストのアイテムの論理削除になり、アクセス判定の対象から外れる", async () => {
      const { list, a } = await newList("delete")
      await ctx.lists.delete(list.id, owner)

      expect((await rawList(list.id)).deletedAt).not.toBeNull()
      expect((await rawListItem(a.id)).deletedAt).not.toBeNull()
      expect(await ctx.entityAccess.findEntityScope(ctx.db, "list", list.id)).toBeNull()
      expect(await ctx.entityAccess.findEntityScope(ctx.db, "listItem", a.id)).toBeNull()
    })

    it("リストのアイテムを外すと論理削除になり、ほかのアイテムは残る", async () => {
      const { a, b } = await newList("remove")
      await ctx.lists.removeItem(a.id, owner)
      expect((await rawListItem(a.id)).deletedAt).not.toBeNull()
      expect((await rawListItem(b.id)).deletedAt).toBeNull()
    })

    it("スコープ外のユーザーはリストの削除もリストのアイテムを外すこともできない", async () => {
      const { list, a } = await newList("scoped")
      await expect(ctx.lists.delete(list.id, stranger)).rejects.toBeInstanceOf(ctx.errors.RowNotFoundError)
      await expect(ctx.lists.removeItem(a.id, stranger)).rejects.toBeInstanceOf(ctx.errors.RowNotFoundError)
      expect((await rawList(list.id)).deletedAt).toBeNull()
      expect((await rawListItem(a.id)).deletedAt).toBeNull()
    })
  })

  describe("同名のカタログアイテムの操作（#64・#179）", () => {
    it("削除済みのアイテムは、ID を渡しても購入済みにも未購入にもしない", async () => {
      const scope = { userId: owner, groupId: null }
      const gone = await newItem("same-name")
      const bought = await newItem("revert-same")
      const { db, schema, drizzle } = ctx
      const purchasedAt = new Date()
      await db.update(schema.items).set({ purchasedAt }).where(drizzle.eq(schema.items.id, bought.id))
      await ctx.items.delete(gone.id, owner)
      await ctx.items.delete(bought.id, owner)

      expect(await ctx.scope.markItemsPurchased(ctx.db, scope, [gone.id], new Date())).toEqual([])
      expect(await ctx.scope.markItemsUnpurchased(ctx.db, scope, [bought.id])).toEqual([])
      expect((await rawItem(gone.id)).purchasedAt).toBeNull()
      expect((await rawItem(bought.id)).purchasedAt).not.toBeNull()
    })
  })

  describe("同期のアクセス判定とゲストのデータの取り込み", () => {
    it("削除済みのエンティティは所有スコープの判定で見つからない。ID の重なりの判定では見つかる", async () => {
      const item = await newItem("access-deleted")
      await ctx.items.delete(item.id, owner)
      expect(await ctx.entityAccess.findEntityScope(ctx.db, "item", item.id)).toBeNull()
      expect(
        await ctx.entityAccess.findEntityScope(ctx.db, "item", item.id, { includeDeleted: true })
      ).toEqual({ userId: owner, groupId: null })
    })

    it("取り込み: 削除済みの同名のタグには寄せず、新しいタグを作る。削除済みと同じ ID は復活させない", async () => {
      const { db, schema, drizzle } = ctx
      const deleted = await newTag("取り込みタグ")
      await ctx.tags.delete(deleted.id, owner)
      const guestTagId = crypto.randomUUID()
      const empty = { items: [], lists: [], listItems: [], history: [] }

      await ctx.merge.merge(owner, {
        ...empty,
        tags: [
          { id: guestTagId, name: "取り込みタグ", createdAt: new Date() },
          { id: deleted.id, name: "取り込みタグ", createdAt: new Date() },
        ],
      })

      // 名前は暗号化されるので、読んでから比べる（#297）
      const rows = (
        await db
          .select({ id: schema.tags.id, name: schema.tags.name, deletedAt: schema.tags.deletedAt })
          .from(schema.tags)
          .where(drizzle.eq(schema.tags.userId, owner))
      ).filter((r) => r.name === "取り込みタグ")
      const byId = new Map(rows.map((r) => [r.id, r.deletedAt]))
      expect(byId.get(deleted.id)).not.toBeNull()
      expect(byId.has(guestTagId)).toBe(true)
      expect(byId.get(guestTagId)).toBeNull()
    })
  })
})
