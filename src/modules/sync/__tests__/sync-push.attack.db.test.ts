// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { SyncPushOperation } from "@/shared/schemas/sync"
import { withEmailHash } from "@/test/userRows"

/**
 * sync.push 版 2 の完了・取り消し（itemIds）を壊しにいく実 DB のテスト（#298 段階 1・攻撃側）
 * DB_TEST_URL があるときだけ流す。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL
if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const T1 = "2026-01-01T00:00:00.000Z"
const T2 = "2026-01-02T00:00:00.000Z"
const T3 = "2026-01-03T00:00:00.000Z"

describe.skipIf(!TEST_DB_URL)("sync.push 版 2 の完了・取り消し（実 DB・攻撃側）", () => {
  const owner = crypto.randomUUID()
  const stranger = crypto.randomUUID()
  const group = crypto.randomUUID()
  const otherGroup = crypto.randomUUID()

  type Ctx = {
    db: typeof import("@/infrastructure/db/drizzle/client").db
    schema: typeof import("@/infrastructure/db/drizzle/schema")
    drizzle: typeof import("drizzle-orm")
    service: typeof import("../application/services/SyncPushService").syncPushService
  }
  let ctx: Ctx

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    ctx = {
      db: (await import("@/infrastructure/db/drizzle/client")).db,
      schema: await import("@/infrastructure/db/drizzle/schema"),
      drizzle: await import("drizzle-orm"),
      service: (await import("../application/services/SyncPushService")).syncPushService,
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
  })

  afterAll(async () => {
    if (!ctx) return
    const { db, schema, drizzle } = ctx
    await db.delete(schema.syncOperations).where(drizzle.inArray(schema.syncOperations.userId, [owner, stranger]))
    await db.delete(schema.users).where(drizzle.inArray(schema.users.id, [owner, stranger]))
    await db.delete(schema.groups).where(drizzle.inArray(schema.groups.id, [group, otherGroup]))
  })

  const op = (over: Partial<SyncPushOperation> & Pick<SyncPushOperation, "entity" | "type">): SyncPushOperation => ({
    opId: crypto.randomUUID(),
    entityId: crypto.randomUUID(),
    clientTime: T2,
    ...over,
  })
  const push = async (userId: string, operation: SyncPushOperation, version = 2) =>
    (await ctx.service.push(userId, [operation], version)).results[0]

  const uniqueName = () => `品-${crypto.randomUUID()}`

  async function newItem(over: { name: string; userId?: string; groupId?: string; purchasedAt?: Date; deletedAt?: Date }) {
    const id = crypto.randomUUID()
    await ctx.db.insert(ctx.schema.items).values({
      id,
      name: over.name,
      userId: over.groupId ? null : (over.userId ?? owner),
      groupId: over.groupId ?? null,
      purchasedAt: over.purchasedAt ?? null,
      deletedAt: over.deletedAt ?? null,
    })
    return id
  }

  /** リスト（個人または group）に、チェック済み 2 件・未チェック 1 件・チェック済みで論理削除済み 1 件 */
  async function newList(over: { userId?: string; groupId?: string; purchasedAt?: Date; listDeletedAt?: Date } = {}) {
    const id = crypto.randomUUID()
    await ctx.db.insert(ctx.schema.shoppingLists).values({
      id,
      name: "買い物",
      userId: over.groupId ? null : (over.userId ?? owner),
      groupId: over.groupId ?? null,
      status: over.purchasedAt ? "completed" : "in_progress",
      purchasedAt: over.purchasedAt ?? null,
      completedAt: over.purchasedAt ?? null,
      deletedAt: over.listDeletedAt ?? null,
      fieldModifiedAt: over.purchasedAt ? { status: T1, purchasedAt: T1, completedAt: T1, location: T1 } : {},
    })
    const [c1, c2, u1, d1] = [1, 2, 3, 4].map(() => crypto.randomUUID())
    await ctx.db.insert(ctx.schema.listItems).values([
      { id: c1, listId: id, name: "a", checked: true },
      { id: c2, listId: id, name: "b", checked: true },
      { id: u1, listId: id, name: "c", checked: false },
      { id: d1, listId: id, name: "d", checked: true, deletedAt: new Date(T1) },
    ])
    return { id, c1, c2, u1, d1 }
  }

  async function raw(table: "items" | "shoppingLists" | "listItems", id: string) {
    const t = ctx.schema[table]
    const [row] = await ctx.db.select().from(t).where(ctx.drizzle.eq(t.id, id))
    return row as Record<string, unknown> & { purchasedAt?: Date | null; deletedAt: Date | null; status?: string }
  }
  const purchased = async (id: string) => (await raw("items", id)).purchasedAt?.toISOString() ?? null

  const finish = (listId: string, patch: Record<string, unknown>, clientTime = T2) =>
    op({ entity: "list", type: "finishShopping", entityId: listId, patch, clientTime })
  const revert = (listId: string, patch: Record<string, unknown>, clientTime = T2) =>
    op({ entity: "list", type: "revertHistory", entityId: listId, patch, clientTime })

  describe("itemIds に入れた、書き換えてはいけない商品", () => {
    it("完了: ほかの人・ほかのグループ・削除済み・購入済みの商品の ID を入れても書き換わらず、結果は applied", async () => {
      const name = uniqueName()
      const mine = await newItem({ name })
      const theirs = await newItem({ name, userId: stranger })
      const foreignGroup = await newItem({ name, groupId: otherGroup })
      const deleted = await newItem({ name, deletedAt: new Date(T1) })
      const already = await newItem({ name, purchasedAt: new Date(T1) })
      const list = await newList()

      const result = await push(owner, finish(list.id, { itemIds: [mine, theirs, foreignGroup, deleted, already], checkedEntryIds: [list.c1, list.c2] }))
      expect(result).toEqual({ opId: expect.any(String), status: "applied" })

      expect(await purchased(mine)).toBe(T2)
      expect(await purchased(theirs)).toBeNull()
      expect(await purchased(foreignGroup)).toBeNull()
      expect(await purchased(deleted)).toBeNull()
      expect((await raw("items", deleted)).deletedAt).not.toBeNull()
      // 購入済みの商品は購入日時を変えない
      expect(await purchased(already)).toBe(T1)
    })

    it("取り消し: ほかの人・ほかのグループ・削除済み・未購入の商品の ID を入れても書き換わらず、結果は applied", async () => {
      const name = uniqueName()
      const mine = await newItem({ name, purchasedAt: new Date(T1) })
      const theirs = await newItem({ name, userId: stranger, purchasedAt: new Date(T1) })
      const foreignGroup = await newItem({ name, groupId: otherGroup, purchasedAt: new Date(T1) })
      const deleted = await newItem({ name, purchasedAt: new Date(T1), deletedAt: new Date(T1) })
      const unpurchased = await newItem({ name })
      const list = await newList({ purchasedAt: new Date(T1) })

      const result = await push(owner, revert(list.id, { itemIds: [mine, theirs, foreignGroup, deleted, unpurchased] }, T3))
      expect(result).toEqual({ opId: expect.any(String), status: "applied" })

      expect(await purchased(mine)).toBeNull()
      expect(await purchased(theirs)).toBe(T1)
      expect(await purchased(foreignGroup)).toBe(T1)
      expect(await purchased(deleted)).toBe(T1)
      expect(await purchased(unpurchased)).toBeNull()
      expect((await raw("shoppingLists", list.id)).status).toBe("in_progress")
    })

    it("グループのリストの完了・取り消し: グループの商品だけを当て、自分の個人の商品は書き換えない", async () => {
      const name = uniqueName()
      const inGroup = await newItem({ name, groupId: group })
      const personal = await newItem({ name })
      const otherG = await newItem({ name, groupId: otherGroup })
      const list = await newList({ groupId: group })

      expect(await push(owner, finish(list.id, { itemIds: [inGroup, personal, otherG], checkedEntryIds: [list.c1, list.c2] }))).toMatchObject({ status: "applied" })
      expect(await purchased(inGroup)).toBe(T2)
      expect(await purchased(personal)).toBeNull()
      expect(await purchased(otherG)).toBeNull()

      expect(await push(owner, revert(list.id, { itemIds: [inGroup, personal, otherG] }, T3))).toMatchObject({ status: "applied" })
      expect(await purchased(inGroup)).toBeNull()
      expect((await raw("shoppingLists", list.id)).status).toBe("in_progress")
    })

    it("重なった ID・同じ ID を何度も入れても、1 回だけ書き換える", async () => {
      const name = uniqueName()
      const a = await newItem({ name })
      const list = await newList()
      const result = await push(owner, finish(list.id, { itemIds: [a, a, a], checkedEntryIds: [list.c1, list.c1, list.c2] }))
      expect(result).toMatchObject({ status: "applied" })
      expect(await purchased(a)).toBe(T2)
    })

    it("itemIds が空でも、完了はリストを完了にし、取り消しはリストを戻す", async () => {
      const list = await newList()
      expect(await push(owner, finish(list.id, { itemIds: [], checkedEntryIds: [list.c1, list.c2] }))).toMatchObject({ status: "applied" })
      expect((await raw("shoppingLists", list.id)).status).toBe("completed")
      expect(await push(owner, revert(list.id, { itemIds: [] }, T3))).toMatchObject({ status: "applied" })
      expect((await raw("shoppingLists", list.id)).status).toBe("in_progress")
    })

    it("itemIds の上限 (1000 件) ちょうどでも当てられる", async () => {
      const name = uniqueName()
      const a = await newItem({ name })
      const noise = Array.from({ length: 999 }, () => crypto.randomUUID())
      const list = await newList()
      expect(await push(owner, finish(list.id, { itemIds: [a, ...noise], checkedEntryIds: [list.c1, list.c2] }))).toMatchObject({ status: "applied" })
      expect(await purchased(a)).toBe(T2)
    })
  })

  describe("ほかの人・使えないリストへの操作", () => {
    it("ほかの人のリストに自分の商品の ID で完了・取り消しを送っても、何も書き換わらない", async () => {
      const name = uniqueName()
      const mine = await newItem({ name })
      const strangersList = await newList({ userId: stranger })

      const f = await push(owner, finish(strangersList.id, { itemIds: [mine], checkedEntryIds: [strangersList.c1, strangersList.c2] }))
      expect(f).toMatchObject({ status: "rejected", reason: "not_found" })
      expect(f).not.toHaveProperty("serverRow")
      expect((await raw("shoppingLists", strangersList.id)).status).toBe("in_progress")
      expect(await purchased(mine)).toBeNull()
    })

    it("ほかの人の商品の ID を、ほかの人のリストの取り消しで送っても、その人の商品は戻らない", async () => {
      const name = uniqueName()
      const theirs = await newItem({ name, userId: stranger, purchasedAt: new Date(T1) })
      const strangersList = await newList({ userId: stranger, purchasedAt: new Date(T1) })
      const r = await push(owner, revert(strangersList.id, { itemIds: [theirs] }, T3))
      expect(r).toMatchObject({ status: "rejected", reason: "not_found" })
      expect(await purchased(theirs)).toBe(T1)
      expect((await raw("shoppingLists", strangersList.id)).status).toBe("completed")
    })

    it("グループを抜けた人は、グループのリストを ID で完了できない", async () => {
      const name = uniqueName()
      const inOther = await newItem({ name, groupId: otherGroup })
      const list = await newList({ groupId: otherGroup })
      const r = await push(owner, finish(list.id, { itemIds: [inOther], checkedEntryIds: [list.c1, list.c2] }))
      expect(r).toMatchObject({ status: "rejected" })
      expect(await purchased(inOther)).toBeNull()
    })

    it("削除済みのリストの完了は何も書き換えず conflict", async () => {
      const name = uniqueName()
      const a = await newItem({ name })
      const list = await newList({ listDeletedAt: new Date(T1) })
      const r = await push(owner, finish(list.id, { itemIds: [a], checkedEntryIds: [list.c1, list.c2] }))
      expect(r.status).toBe("conflict")
      expect(await purchased(a)).toBeNull()
    })
  })

  describe("checkedEntryIds とサーバーのチェック済みの集まり", () => {
    const expectNotFinished = async (list: { id: string; u1: string }, itemId: string) => {
      expect((await raw("shoppingLists", list.id)).status).toBe("in_progress")
      expect((await raw("listItems", list.u1)).deletedAt).toBeNull()
      expect(await purchased(itemId)).toBeNull()
    }

    it("部分集合 (サーバーのチェック済みより少ない) は conflict (stale) で、何も書き換えない", async () => {
      const a = await newItem({ name: uniqueName() })
      const list = await newList()
      const r = await push(owner, finish(list.id, { itemIds: [a], checkedEntryIds: [list.c1] }))
      expect(r).toMatchObject({ status: "conflict", reason: "stale", serverRow: { id: list.id } })
      await expectNotFinished(list, a)
    })

    it("上位集合 (未チェックの行を含む) は conflict (stale) で、何も書き換えない", async () => {
      const a = await newItem({ name: uniqueName() })
      const list = await newList()
      const r = await push(owner, finish(list.id, { itemIds: [a], checkedEntryIds: [list.c1, list.c2, list.u1] }))
      expect(r).toMatchObject({ status: "conflict", reason: "stale" })
      await expectNotFinished(list, a)
    })

    it("空の checkedEntryIds は conflict (stale) で、何も書き換えない", async () => {
      const a = await newItem({ name: uniqueName() })
      const list = await newList()
      const r = await push(owner, finish(list.id, { itemIds: [a], checkedEntryIds: [] }))
      expect(r).toMatchObject({ status: "conflict", reason: "stale" })
      await expectNotFinished(list, a)
    })

    it("削除済みの行の ID を足しても、別のリストの行の ID に差し替えても、集まりが違えば conflict", async () => {
      const a = await newItem({ name: uniqueName() })
      const list = await newList()
      const other = await newList()
      expect(await push(owner, finish(list.id, { itemIds: [a], checkedEntryIds: [list.c1, list.c2, list.d1] }))).toMatchObject({ status: "conflict", reason: "stale" })
      expect(await push(owner, finish(list.id, { itemIds: [a], checkedEntryIds: [list.c1, other.c2] }))).toMatchObject({ status: "conflict", reason: "stale" })
      expect(await push(owner, finish(list.id, { itemIds: [a], checkedEntryIds: [crypto.randomUUID(), crypto.randomUUID()] }))).toMatchObject({ status: "conflict", reason: "stale" })
      await expectNotFinished(list, a)
    })

    it("順番が違う・重なりがある checkedEntryIds でも、集まりが同じなら applied", async () => {
      const a = await newItem({ name: uniqueName() })
      const list = await newList()
      expect(await push(owner, finish(list.id, { itemIds: [a], checkedEntryIds: [list.c2, list.c1, list.c2] }))).toMatchObject({ status: "applied" })
      expect(await purchased(a)).toBe(T2)
    })

    it("conflict になった操作の再送は duplicate で、あとから集まりが合っても適用しない", async () => {
      const a = await newItem({ name: uniqueName() })
      const list = await newList()
      const bad = finish(list.id, { itemIds: [a], checkedEntryIds: [list.c1] })
      expect(await push(owner, bad)).toMatchObject({ status: "conflict" })
      expect(await push(owner, bad)).toMatchObject({ status: "duplicate" })
      expect((await raw("shoppingLists", list.id)).status).toBe("in_progress")
    })

    it("適用済みの完了の再送は duplicate で、二重に書き換えない", async () => {
      const a = await newItem({ name: uniqueName() })
      const list = await newList()
      const good = finish(list.id, { itemIds: [a], checkedEntryIds: [list.c1, list.c2] })
      expect(await push(owner, good)).toMatchObject({ status: "applied" })
      expect(await push(owner, good)).toMatchObject({ status: "duplicate" })
      expect(await purchased(a)).toBe(T2)
    })
  })

  describe("版の判定", () => {
    it("版 1 の要求は、itemIds が別の商品を指していても名前で照合し、itemIds の商品には触れない", async () => {
      const name = uniqueName()
      const byName = await newItem({ name: "a" })
      const decoy = await newItem({ name })
      const list = await newList()
      // 版 1 の照合: チェック済み (a, b) と同名の商品
      const r = await push(owner, finish(list.id, { itemIds: [decoy], checkedEntryIds: [] }), 1)
      expect(r).toMatchObject({ status: "applied" })
      expect(await purchased(decoy)).toBeNull()
      expect((await raw("shoppingLists", list.id)).status).toBe("completed")
      expect(byName).toBeTruthy()
    })

    it("版 1 の要求の itemIds が他人の商品でも、書き換えない", async () => {
      const theirs = await newItem({ name: "a", userId: stranger, purchasedAt: new Date(T1) })
      const list = await newList({ purchasedAt: new Date(T1) })
      expect(await push(owner, revert(list.id, { itemIds: [theirs] }, T3), 1)).toMatchObject({ status: "applied" })
      expect(await purchased(theirs)).toBe(T1)
    })

    it("同じリクエストの複数の操作は、同じ版で当てる", async () => {
      const a = await newItem({ name: uniqueName() })
      const b = await newItem({ name: uniqueName() })
      const l1 = await newList()
      const l2 = await newList()
      const { results } = await ctx.service.push(
        owner,
        [
          finish(l1.id, { itemIds: [a], checkedEntryIds: [l1.c1, l1.c2] }),
          finish(l2.id, { itemIds: [b] }), // 版 2 で checkedEntryIds がない → rejected。1 件目は適用される
        ],
        2
      )
      expect(results.map((r) => r.status)).toEqual(["applied", "rejected"])
      expect(await purchased(a)).toBe(T2)
      expect(await purchased(b)).toBeNull()
      expect((await raw("shoppingLists", l2.id)).status).toBe("in_progress")
    })
  })
})
