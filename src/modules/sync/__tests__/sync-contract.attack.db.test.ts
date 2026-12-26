// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import postgres from "postgres"
import type { SyncPushOperation } from "@/shared/schemas/sync"
import { withEmailHash } from "@/test/userRows"
import { planGuestTagMerge } from "../domain/services/planGuestTagMerge"

/**
 * 版 1 とサーバーの名前の照合（#298 の段階 3）・版 2（#299 の段階 5）を外した後を、実際のルーターと実 DB で攻める
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const T1 = "2026-01-01T00:00:00.000Z"
const T2 = "2026-01-02T00:00:00.000Z"

describe.skipIf(!TEST_DB_URL)("sync の版と取り込みのタグの攻撃（実 DB・実ルーター）", () => {
  type Ctx = {
    db: typeof import("@/infrastructure/db/drizzle/client").db
    schema: typeof import("@/infrastructure/db/drizzle/schema")
    drizzle: typeof import("drizzle-orm")
    sync: typeof import("@/infrastructure/trpc/routers/sync").syncRouter
    catalog: typeof import("@/infrastructure/trpc/routers/catalog").catalogRouter
    raw: ReturnType<typeof postgres>
  }
  let ctx: Ctx
  const users: string[] = []
  const groups: string[] = []

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    ctx = {
      db: (await import("@/infrastructure/db/drizzle/client")).db,
      schema: await import("@/infrastructure/db/drizzle/schema"),
      drizzle: await import("drizzle-orm"),
      sync: (await import("@/infrastructure/trpc/routers/sync")).syncRouter,
      catalog: (await import("@/infrastructure/trpc/routers/catalog")).catalogRouter,
      raw: postgres(TEST_DB_URL as string, { max: 2 }),
    }
  })

  afterAll(async () => {
    if (!ctx) return
    const { db, schema, drizzle } = ctx
    if (users.length) {
      await db.delete(schema.syncOperations).where(drizzle.inArray(schema.syncOperations.userId, users))
      await db.delete(schema.users).where(drizzle.inArray(schema.users.id, users))
    }
    if (groups.length) await db.delete(schema.groups).where(drizzle.inArray(schema.groups.id, groups))
    await ctx.raw.end()
  })

  async function newUser() {
    const id = crypto.randomUUID()
    await ctx.db.insert(ctx.schema.users).values(withEmailHash([{ id, email: `${id}@example.com` }]))
    users.push(id)
    return id
  }
  async function newGroup(memberId: string) {
    const id = crypto.randomUUID()
    await ctx.db.insert(ctx.schema.groups).values({ id, name: "g", inviteCode: id.slice(0, 8).toUpperCase() })
    await ctx.db.insert(ctx.schema.groupMembers).values({ id: crypto.randomUUID(), groupId: id, userId: memberId })
    groups.push(id)
    return id
  }
  const caller = (userId: string) => ctx.sync.createCaller({ userId } as never)
  const op = (over: Partial<SyncPushOperation> & Pick<SyncPushOperation, "entity" | "type">): SyncPushOperation => ({
    opId: crypto.randomUUID(),
    entityId: crypto.randomUUID(),
    clientTime: T2,
    ...over,
  })

  const empty = { tags: [], items: [], lists: [], listItems: [], history: [] }
  const tag = (id: string, name = "食品") => ({ id, name, createdAt: T1 })
  const item = (tagIds: string[]) => ({ id: crypto.randomUUID(), name: "牛乳", quantity: 1, tagIds, createdAt: T1 })

  const tagRows = (userId: string) =>
    ctx.raw<{ id: string; deleted: boolean; group_id: string | null }[]>`
      SELECT id, deleted_at IS NOT NULL AS deleted, group_id FROM tags WHERE user_id = ${userId}`
  const linksOf = async (itemId: string) =>
    (await ctx.raw<{ tag_id: string }[]>`SELECT tag_id FROM item_tags WHERE item_id = ${itemId}`).map((r) => r.tag_id)

  describe("版 1・2 を含む対応外の版は、何も書き換えない", () => {
    /** ユーザーに関わる行をそのまま（暗号文も時刻も）読む */
    async function snapshot(userId: string) {
      const q = (text: string) => ctx.raw.unsafe(text, [userId])
      return {
        items: await q("SELECT * FROM items WHERE user_id = $1 ORDER BY id"),
        tags: await q("SELECT * FROM tags WHERE user_id = $1 ORDER BY id"),
        lists: await q("SELECT * FROM shopping_lists WHERE user_id = $1 ORDER BY id"),
        listItems: await q("SELECT * FROM list_items WHERE user_id = $1 ORDER BY id"),
        operations: await q("SELECT * FROM sync_operations WHERE user_id = $1 ORDER BY id"),
      }
    }

    async function setup() {
      const user = await newUser()
      const ids = { item: crypto.randomUUID(), list: crypto.randomUUID(), entry: crypto.randomUUID() }
      const res = await caller(user).push({
        protocolVersion: 3,
        operations: [
          op({ entity: "item", type: "create", entityId: ids.item, patch: { name: "牛乳" }, clientTime: T1 }),
          op({ entity: "list", type: "create", entityId: ids.list, patch: { name: "買い物" }, clientTime: T1 }),
          op({ entity: "listItem", type: "create", entityId: ids.entry, patch: { listId: ids.list, name: "牛乳", checked: true }, clientTime: T1 }),
        ],
      })
      expect(res.results.map((r) => r.status)).toEqual(["applied", "applied", "applied"])
      // 版 1 の端末が積んでいた形（itemIds なしの完了）と、版 2 の形、ふつうの作成・更新・削除
      const operations = [
        op({ entity: "list", type: "finishShopping", entityId: ids.list, patch: { location: "店" } }),
        op({ entity: "list", type: "finishShopping", entityId: ids.list, patch: { itemIds: [ids.item], checkedEntryIds: [ids.entry] } }),
        op({ entity: "item", type: "update", entityId: ids.item, patch: { name: "豆乳" } }),
        op({ entity: "tag", type: "create", patch: { name: "食品" } }),
        op({ entity: "item", type: "delete", entityId: ids.item }),
      ]
      return { user, operations }
    }

    it.each([1, 2, 0, 5])("版 %i の sync.push は CLIENT_TOO_OLD で、行も操作の記録も変わらない", async (version) => {
      const { user, operations } = await setup()
      const before = await snapshot(user)
      const error = await caller(user)
        .push({ protocolVersion: version, operations })
        .then(() => null, (e: { code: string; message: string }) => e)
      expect(error).not.toBeNull()
      // 0 は入力の検証で断られてもよい（どちらでも何も書かない）
      if (version !== 0) expect(error).toMatchObject({ code: "PRECONDITION_FAILED", message: "CLIENT_TOO_OLD" })
      expect(await snapshot(user)).toEqual(before)
    })

    it("版 2 で断った操作は記録に残らないので、更新して版 4 で送り直すと当たる（duplicate にならない）", async () => {
      const { user, operations } = await setup()
      await expect(caller(user).push({ protocolVersion: 2, operations })).rejects.toMatchObject({ message: "CLIENT_TOO_OLD" })
      const res = await caller(user).push({ protocolVersion: 4, operations: [operations[1]] })
      expect(res.results[0]).toMatchObject({ status: "applied" })
    })

    it.each([1, 2])("版 %i の sync.pull は CLIENT_TOO_OLD で、何も返さない", async (protocolVersion) => {
      const { user } = await setup()
      await expect(caller(user).pull({ protocolVersion })).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: "CLIENT_TOO_OLD",
      })
    })

    it.each([
      ["版 2", { protocolVersion: 2 }],
      ["版のない", {}],
    ])("%s の sync.merge は CLIENT_TOO_OLD で何も書かず、同じデータを版 4 で送ると取り込める", async (_, version) => {
      const { user } = await setup()
      const before = await snapshot(user)
      const id = crypto.randomUUID()
      const data = { ...empty, tags: [tag(id)], items: [item([id])] }
      await expect(caller(user).merge({ ...version, data })).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: "CLIENT_TOO_OLD",
      })
      expect(await snapshot(user)).toEqual(before)
      const { mergeResult } = await caller(user).merge({ protocolVersion: 4, data })
      expect(mergeResult).toMatchObject({ notImportedCount: 0, alreadyMergedCount: 0 })
    })
  })

  describe("sync.merge のタグ", () => {
    it("同じ ID のタグが 1 つの要求に 2 回あっても、タグは 1 つで失敗にしない", async () => {
      const user = await newUser()
      const id = crypto.randomUUID()
      const milk = item([id])
      const { mergeResult, idMappings } = await caller(user).merge({
        protocolVersion: 4,
        data: { ...empty, tags: [tag(id), tag(id, "別の名前")], items: [milk] },
      })
      expect(mergeResult).toMatchObject({ success: true, notImportedCount: 0, alreadyMergedCount: 1 })
      expect(idMappings).toEqual([])
      expect((await tagRows(user)).map((r) => r.id)).toEqual([id])
      expect(await linksOf(milk.id)).toEqual([id])
    })

    it("ほかの人のタグの ID が 1 つの要求に 2 回あっても、他人のタグは変わらず、商品は自分のタグに付く", async () => {
      const owner = await newUser()
      const user = await newUser()
      const foreign = crypto.randomUUID()
      await ctx.db.insert(ctx.schema.tags).values({ id: foreign, name: "他人", userId: owner })
      const milk = item([foreign])
      const { mergeResult } = await caller(user).merge({
        protocolVersion: 4,
        data: { ...empty, tags: [tag(foreign), tag(foreign)], items: [milk] },
      })
      expect(mergeResult.notImportedCount).toBe(0)
      const mine = (await tagRows(user)).map((r) => r.id)
      const links = await linksOf(milk.id)
      expect(links).toHaveLength(1)
      expect(mine).toContain(links[0])
      expect(links[0]).not.toBe(foreign)
      expect((await tagRows(owner)).map((r) => r.id)).toEqual([foreign])
    })

    it("削除した自分のタグの ID を送り直しても、復活させず、商品にも付けない", async () => {
      const user = await newUser()
      const id = crypto.randomUUID()
      await ctx.db.insert(ctx.schema.tags).values({ id, name: "食品", userId: user, deletedAt: new Date(T1) })
      const milk = item([id])
      const { mergeResult, idMappings } = await caller(user).merge({
        protocolVersion: 4,
        data: { ...empty, tags: [tag(id)], items: [milk] },
      })
      expect(mergeResult).toMatchObject({ notImportedCount: 0, alreadyMergedCount: 1 })
      expect(idMappings).toEqual([])
      expect(await tagRows(user)).toEqual([{ id, deleted: true, group_id: null }])
      expect(await linksOf(milk.id)).toEqual([])
    })

    it.each(["自分が入っているグループ", "自分が入っていないグループ"])(
      "%s のタグの ID は新しい ID にし、商品とリストの商品の tagIds もその ID にする",
      async (kind) => {
        const owner = await newUser()
        const user = await newUser()
        const group = await newGroup(kind === "自分が入っているグループ" ? user : owner)
        const groupTag = crypto.randomUUID()
        await ctx.db.insert(ctx.schema.tags).values({ id: groupTag, name: "食品", groupId: group })
        const milk = item([groupTag])
        const listId = crypto.randomUUID()
        const entryId = crypto.randomUUID()
        const { idMappings, mergeResult } = await caller(user).merge({
          protocolVersion: 4,
          data: {
            ...empty,
            tags: [tag(groupTag)],
            items: [milk],
            lists: [{ id: listId, name: "買い物", status: "in_progress", createdAt: T1 }],
            listItems: [{ id: entryId, listId, name: "牛乳", quantity: 1, tagIds: [groupTag], checked: false, createdAt: T1 }],
          },
        })
        expect(mergeResult.notImportedCount).toBe(0)
        expect(idMappings).toHaveLength(1)
        const newId = idMappings[0].serverId
        expect(newId).not.toBe(groupTag)
        expect(await tagRows(user)).toEqual([{ id: newId, deleted: false, group_id: null }])
        expect(await linksOf(milk.id)).toEqual([newId])
        const [entry] = await ctx.raw<{ tag_ids: string[] }[]>`SELECT tag_ids FROM list_items WHERE id = ${entryId}`
        expect(entry.tag_ids).toEqual([newId])
        const [theirs] = await ctx.raw<{ group_id: string; user_id: string | null }[]>`SELECT group_id, user_id FROM tags WHERE id = ${groupTag}`
        expect(theirs).toEqual({ group_id: group, user_id: null })
      }
    )

    it("同じ取り込みを同時に送っても、タグも商品も二重にならず、失敗にしない", async () => {
      const user = await newUser()
      const id = crypto.randomUUID()
      const data = { ...empty, tags: [tag(id)], items: [item([id])] }
      const results = await Promise.all(Array.from({ length: 4 }, () => caller(user).merge({ protocolVersion: 4, data })))
      expect(results.map((r) => r.mergeResult.notImportedCount)).toEqual([0, 0, 0, 0])
      expect((await tagRows(user)).map((r) => r.id)).toEqual([id])
      expect(await linksOf(data.items[0].id)).toEqual([id])
    })
  })

  describe("端末の突き合わせに使う一覧（サーバーの名前のまとめを外した後の守り）", () => {
    it("catalog.getTags（groupId なし）は、自分の個人の削除していないタグだけを返し、突き合わせの結果はそれにだけ付け替える", async () => {
      const other = await newUser()
      const user = await newUser()
      const group = await newGroup(user)
      const mine = crypto.randomUUID()
      await ctx.db.insert(ctx.schema.tags).values([
        { id: crypto.randomUUID(), name: "食品", userId: other },
        { id: crypto.randomUUID(), name: "食品", userId: user, deletedAt: new Date(T1) },
        { id: crypto.randomUUID(), name: "食品", groupId: group },
        { id: crypto.randomUUID(), name: "食品", userId: user, groupId: group },
        { id: mine, name: "食品", userId: user },
      ])
      const own = await ctx.catalog.createCaller({ userId: user } as never).getTags({})
      expect(own.map((t) => t.id)).toEqual([mine])
      const guest = crypto.randomUUID()
      const plan = planGuestTagMerge([{ id: guest, name: "食品" }], own)
      expect(plan.tagsToSend).toEqual([])
      expect([...plan.tagIdMap]).toEqual([[guest, mine]])
    })
  })
})
