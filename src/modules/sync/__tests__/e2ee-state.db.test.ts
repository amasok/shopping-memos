// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { SyncPushOperation } from "@/shared/schemas/sync"
import { createE2eeFixture, e1, e1g, type KeyState } from "@/test/e2eeDb"

/**
 * 利用者の鍵の状態ごとの同期の受け付け（#299 の 1.7）を実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const T1 = "2026-01-01T00:00:00.000Z"
const PLAIN = "牛乳"

describe.skipIf(!TEST_DB_URL)("鍵の状態ごとの同期（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let drizzle: typeof import("drizzle-orm")
  let pushService: typeof import("../application/services/SyncPushService").syncPushService
  let pullService: typeof import("../application/services/SyncPullService").syncPullService
  let mergeService: typeof import("../application/services/DataMergeService").dataMergeService
  let syncRouter: typeof import("@/infrastructure/trpc/routers/sync").syncRouter
  let fixture: ReturnType<typeof createE2eeFixture>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    drizzle = await import("drizzle-orm")
    pushService = (await import("../application/services/SyncPushService")).syncPushService
    pullService = (await import("../application/services/SyncPullService")).syncPullService
    mergeService = (await import("../application/services/DataMergeService")).dataMergeService
    syncRouter = (await import("@/infrastructure/trpc/routers/sync")).syncRouter
    fixture = createE2eeFixture(db)
  })

  afterAll(async () => {
    await fixture?.cleanup()
  })

  const op = (over: Partial<SyncPushOperation> & Pick<SyncPushOperation, "entity" | "type">): SyncPushOperation => ({
    opId: crypto.randomUUID(),
    entityId: crypto.randomUUID(),
    clientTime: T1,
    ...over,
  })
  const push1 = async (userId: string, operation: SyncPushOperation, version = 3) =>
    (await pushService.push(userId, [operation], version)).results[0]
  const createItem = (name: string, groupId?: string) => op({ entity: "item", type: "create", patch: { name, groupId } })
  const itemRow = async (id: string) =>
    (await db.select().from(schema.items).where(drizzle.eq(schema.items.id, id)))[0]
  const logOf = async (opId: string) =>
    (await db.select().from(schema.syncOperations).where(drizzle.eq(schema.syncOperations.id, opId)))[0].payload

  describe("個人の行とグループの行の受け付け", () => {
    it.each<[KeyState, string, string | undefined]>([
      ["noKeys", "平文", undefined],
      ["noKeys", "e1", "E2EE_NO_KEYS"],
      ["ready", "平文", undefined],
      ["ready", "e1", undefined],
      ["encrypting", "平文", undefined],
      ["encrypting", "e1", undefined],
      ["migrated", "平文", "E2EE_PLAINTEXT_REJECTED"],
      ["migrated", "e1", undefined],
    ])("%s の利用者の個人の行の%s → %s", async (state, kind, reason) => {
      const user = await fixture.user(state)
      const create = createItem(kind === "平文" ? PLAIN : e1())
      expect(await push1(user, create)).toMatchObject(reason ? { status: "rejected", reason } : { status: "applied" })
      expect(await itemRow(create.entityId)).toEqual(reason ? undefined : expect.objectContaining({ userId: user }))
    })

    it.each<KeyState>(["noKeys", "ready", "encrypting", "migrated"])(
      "%s の利用者も、グループの行には平文も個人の鍵の値も書けない（#438）",
      async (state) => {
        const user = await fixture.user(state)
        const group = await fixture.plainGroup(user)
        for (const [name, reason] of [[PLAIN, "E2EE_PLAINTEXT_REJECTED"], [e1(), "E2EE_NOT_ALLOWED_IN_GROUP"]]) {
          const create = createItem(name, group)
          expect(await push1(user, create, 4)).toMatchObject({ status: "rejected", reason })
          expect(await itemRow(create.entityId)).toBeUndefined()
          expect(await logOf(create.opId)).not.toContain(name)
        }
      }
    )

    it.each<KeyState>(["noKeys", "ready", "encrypting", "migrated"])(
      "%s の利用者の個人の行にも平文のグループの行にも、グループの鍵の e1.g の値は入らない（#300）",
      async (state) => {
        const user = await fixture.user(state)
        const group = await fixture.plainGroup(user)
        const own = await fixture.rows(user, null, e1())
        for (const create of [createItem(e1g()), createItem(e1g(), group)]) {
          expect(await push1(user, create, 4)).toMatchObject({ status: "rejected" })
          expect(await itemRow(create.entityId)).toBeUndefined()
        }
        const update = op({ entity: "item", type: "update", entityId: own.item, patch: { memo: e1g() } })
        expect(await push1(user, update, 4)).toMatchObject({ status: "rejected" })
        expect((await itemRow(own.item)).memo).toBe(e1())
      }
    )

    it("移行済みの利用者の更新・リストの商品・購入場所にも平文は書けず、断った平文は操作の記録に残らない", async () => {
      const user = await fixture.user("migrated")
      const own = await fixture.rows(user, null, e1())
      const denied = { status: "rejected", reason: "E2EE_PLAINTEXT_REJECTED" }
      const operations = [
        op({ entity: "item", type: "update", entityId: own.item, patch: { memo: PLAIN } }),
        op({ entity: "tag", type: "update", entityId: own.tag, patch: { name: PLAIN } }),
        op({ entity: "list", type: "update", entityId: own.list, patch: { name: PLAIN } }),
        op({ entity: "listItem", type: "create", patch: { listId: own.list, name: PLAIN } }),
        op({
          entity: "list",
          type: "finishShopping",
          entityId: own.list,
          patch: { location: PLAIN, itemIds: [], checkedEntryIds: [own.listItem] },
        }),
      ]
      for (const operation of operations) {
        expect(await push1(user, operation)).toMatchObject(denied)
        expect(await logOf(operation.opId)).not.toContain(PLAIN)
      }
      // 平文を付けた削除は当たるが、付いてきた平文は記録に残らない
      const remove = op({ entity: "tag", type: "delete", entityId: own.tag, patch: { name: PLAIN } })
      expect(await push1(user, remove)).toMatchObject({ status: "applied" })
      expect(await logOf(remove.opId)).not.toContain(PLAIN)
      expect((await itemRow(own.item)).memo).toBe(e1())
    })

    it("名前が e1 のリストも、商品の名前を読まずに完了と取り消しができる", async () => {
      const user = await fixture.user("migrated")
      const list = op({ entity: "list", type: "create", patch: { name: e1() } })
      const item = createItem(e1())
      const addEntry = (checked: boolean) =>
        op({ entity: "listItem", type: "create", patch: { listId: list.entityId, name: e1(), checked } })
      const [bought, left] = [addEntry(true), addEntry(false)]
      for (const operation of [list, item, bought, left]) {
        expect(await push1(user, operation)).toMatchObject({ status: "applied" })
      }
      const finish = op({
        entity: "list",
        type: "finishShopping",
        entityId: list.entityId,
        patch: { location: e1(), itemIds: [item.entityId], checkedEntryIds: [bought.entityId] },
        clientTime: "2026-01-02T00:00:00.000Z",
      })
      expect(await push1(user, finish)).toMatchObject({ status: "applied" })
      expect((await itemRow(item.entityId)).purchasedAt).not.toBeNull()
      const entries = await db.select().from(schema.listItems).where(drizzle.eq(schema.listItems.listId, list.entityId))
      expect(entries.filter((entry) => entry.deletedAt === null).map((entry) => entry.id)).toEqual([bought.entityId])

      const revert = op({
        entity: "list",
        type: "revertHistory",
        entityId: list.entityId,
        patch: { itemIds: [item.entityId] },
        clientTime: "2026-01-03T00:00:00.000Z",
      })
      expect(await push1(user, revert)).toMatchObject({ status: "applied" })
      expect((await itemRow(item.entityId)).purchasedAt).toBeNull()
    })

    it("リストの商品は、親のリストがグループのものなら e1 も平文も断る", async () => {
      const user = await fixture.user("migrated")
      const group = await fixture.plainGroup(user)
      const { list } = await fixture.rows(user, group, PLAIN)
      const add = (name: string) => push1(user, op({ entity: "listItem", type: "create", patch: { listId: list, name } }), 4)
      expect(await add(e1())).toMatchObject({ status: "rejected", reason: "E2EE_NOT_ALLOWED_IN_GROUP" })
      expect(await add(PLAIN)).toMatchObject({ status: "rejected", reason: "E2EE_PLAINTEXT_REJECTED" })
    })

    it("今の世代でない e1 の値は断り、ほかの操作は止めない（作り直した後の、鍵の準備の前も）", async () => {
      const user = await fixture.user("encrypting", 2)
      const send = async () => (await pushService.push(user, [createItem(e1(1)), createItem(e1(2))], 3)).results
      expect(await send()).toMatchObject([{ status: "rejected", reason: "E2EE_KEY_OUTDATED" }, { status: "applied" }])
      await db
        .update(schema.e2eeKeySets)
        .set({ authKeyHash: null, encryptionStartedAt: null })
        .where(drizzle.eq(schema.e2eeKeySets.userId, user))
      expect(await send()).toMatchObject([
        { status: "rejected", reason: "E2EE_KEY_OUTDATED" },
        { status: "rejected", reason: "E2EE_NO_KEYS" },
      ])
    })
  })

  describe("同期の版と世代", () => {
    it.each<KeyState>(["noKeys", "ready", "encrypting", "migrated"])(
      "%s の利用者の古いアプリの push・pull・merge（版 2 と、版のない merge）は、何も変えずに断る",
      async (state) => {
        const user = await fixture.user(state)
        const caller = syncRouter.createCaller({ userId: user } as never)
        const tooOld = { code: "PRECONDITION_FAILED", message: "CLIENT_TOO_OLD" }
        const create = createItem(PLAIN)
        await expect(caller.push({ protocolVersion: 2, operations: [create] })).rejects.toMatchObject(tooOld)
        await expect(caller.pull({ protocolVersion: 2 })).rejects.toMatchObject(tooOld)
        const data = { ...EMPTY, tags: [{ id: crypto.randomUUID(), name: PLAIN, createdAt: T1 }] }
        await expect(caller.merge({ protocolVersion: 2, data })).rejects.toMatchObject(tooOld)
        await expect(caller.merge({ data })).rejects.toMatchObject(tooOld)
        expect(await itemRow(create.entityId)).toBeUndefined()
        expect(await db.select().from(schema.tags).where(drizzle.eq(schema.tags.userId, user))).toEqual([])
        expect(await db.select().from(schema.syncOperations).where(drizzle.eq(schema.syncOperations.userId, user))).toEqual([])
      }
    )

    it.each<KeyState>(["noKeys", "ready"])("%s の利用者は版 3 で、平文のまま同期できる", async (state) => {
      const user = await fixture.user(state)
      const create = createItem(PLAIN)
      const generation = state === "noKeys" ? null : 1
      expect(await pushService.push(user, [create], 3)).toMatchObject({
        results: [{ status: "applied" }],
        e2eeGeneration: generation,
      })
      const pulled = await pullService.pull(user, undefined, 3)
      expect(pulled.e2eeGeneration).toBe(generation)
      expect(pulled.changes.items).toMatchObject([{ id: create.entityId, name: PLAIN }])
      expect((await mergeService.merge(user, EMPTY, undefined, 3)).success).toBe(true)
    })

    it("端末で暗号化した値は s1 で包んで保存し e1 のまま返す", async () => {
      const user = await fixture.user("migrated", 3)
      const create = createItem(e1(3))
      await push1(user, create)
      const [raw] = (await db.execute(
        drizzle.sql`SELECT name FROM items WHERE id = ${create.entityId}`
      )) as unknown as { name: string }[]
      expect(raw.name).toMatch(/^s1\./)
      const pulled = await pullService.pull(user, undefined, 3)
      expect(pulled.changes.items).toMatchObject([{ name: e1(3) }])
      expect(pulled.e2eeGeneration).toBe(3)
    })
  })

  describe("sync.merge", () => {
    it("移行済みの利用者の平文は取り込まず、e1 は取り込む。エラーとログに名前を出さない", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {})
      const user = await fixture.user("migrated")
      const at = { createdAt: new Date() }
      const [plainTag, okTag, list] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
      const item = { quantity: 1, tagIds: [], ...at }
      const result = await mergeService.merge(
        user,
        {
          tags: [{ id: plainTag, name: PLAIN, ...at }, { id: okTag, name: e1(), ...at }],
          items: [{ ...item, id: crypto.randomUUID(), name: e1(), memo: PLAIN }],
          lists: [{ id: list, name: e1(), status: "in_progress", ...at }],
          listItems: [{ ...item, id: crypto.randomUUID(), listId: list, name: PLAIN, checked: false }],
          history: [{ id: crypto.randomUUID(), listId: list, location: PLAIN, purchasedAt: new Date() }],
        },
        undefined,
        3
      )
      expect(result.mergedCounts).toEqual({ tags: 1, items: 0, lists: 1, listItems: 0, history: 0 })
      expect(result.failedRecords).toEqual([
        { entity: "tags", index: 0 },
        { entity: "items", index: 0 },
        { entity: "listItems", index: 0 },
        { entity: "history", index: 0 },
      ])
      expect(JSON.stringify([result.errors, log.mock.calls])).not.toContain(PLAIN)
      log.mockRestore()
    })

    it("グループのリストへの e1 と平文の取り込みは断る（#438）", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {})
      const user = await fixture.user("migrated")
      const { list } = await fixture.rows(user, await fixture.plainGroup(user), PLAIN)
      const base = { listId: list, quantity: 1, tagIds: [], checked: false, createdAt: new Date() }
      const listItems = [e1(), PLAIN].map((name) => ({ ...base, id: crypto.randomUUID(), name }))
      const history = [{ id: crypto.randomUUID(), listId: list, location: e1(), purchasedAt: new Date() }]
      const result = await mergeService.merge(user, { ...EMPTY, listItems, history }, undefined, 4)
      expect(result.failedRecords).toEqual([
        { entity: "listItems", index: 0 },
        { entity: "listItems", index: 1 },
        { entity: "history", index: 0 },
      ])
      expect(result.mergedCounts.listItems).toBe(0)
      vi.restoreAllMocks()
    })

    it("前に平文で取り込んだものを移行の後に送り直しても、失敗に数えない", async () => {
      const user = await fixture.user("ready")
      const tags = [{ id: crypto.randomUUID(), name: PLAIN, createdAt: new Date() }]
      await mergeService.merge(user, { ...EMPTY, tags })
      await db
        .update(schema.e2eeKeySets)
        .set({ encryptionStartedAt: new Date(), migratedAt: new Date() })
        .where(drizzle.eq(schema.e2eeKeySets.userId, user))
      const again = await mergeService.merge(user, { ...EMPTY, tags }, undefined, 3)
      expect(again).toMatchObject({ alreadyMergedCount: 1, failedCount: 0 })
    })

    it("取り込んだ後に変えたり消したりしたリストを送り直しても、変更は戻らず、失敗に数えない（ほかの利用者の行は失敗）", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {})
      const [user, other] = [await fixture.user("encrypting"), await fixture.user("encrypting")]
      const at = new Date()
      const [reverted, removed] = [crypto.randomUUID(), crypto.randomUUID()]
      const data = {
        ...EMPTY,
        lists: [reverted, removed].map((id) => ({
          id, name: e1(), status: "completed" as const, createdAt: at, purchasedAt: at, completedAt: at, location: e1(),
        })),
        listItems: [reverted, removed].map((listId) => ({
          id: crypto.randomUUID(), listId, name: e1(), quantity: 1, tagIds: [], checked: true, createdAt: at,
        })),
      }
      expect(await mergeService.merge(user, data, undefined, 3)).toMatchObject({ failedCount: 0 })
      // 取り込みより後の操作にする（前の時刻だと、項目ごとの時刻の比べで負ける）
      const later = () => ({ clientTime: new Date(Date.now() + 1000).toISOString() })
      for (const operation of [
        op({ entity: "list", type: "revertHistory", entityId: reverted, patch: { itemIds: [] }, ...later() }),
        op({ entity: "list", type: "delete", entityId: removed, ...later() }),
      ]) {
        expect(await push1(user, operation)).toMatchObject({ status: "applied" })
      }

      expect(await mergeService.merge(user, data, undefined, 3)).toMatchObject({ failedCount: 0, alreadyMergedCount: 4 })
      const rows = await db.select().from(schema.shoppingLists).where(drizzle.eq(schema.shoppingLists.userId, user))
      expect(rows.find((row) => row.id === reverted)).toMatchObject({ purchasedAt: null, location: null })
      expect(rows.find((row) => row.id === removed)?.deletedAt).not.toBeNull()

      expect(await mergeService.merge(other, { ...EMPTY, listItems: data.listItems }, undefined, 3)).toMatchObject({
        failedCount: 2,
        alreadyMergedCount: 0,
      })
      vi.restoreAllMocks()
    })

    it("暗号化したタグの ID がほかの利用者と重なったら、付け替えずに失敗にする（付け替えると解けない）", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {})
      const [user, other] = [await fixture.user("encrypting"), await fixture.user()]
      const { tag } = await fixture.rows(other, null, PLAIN)
      const result = await mergeService.merge(
        user,
        { ...EMPTY, tags: [{ id: tag, name: e1(), createdAt: new Date() }] },
        undefined,
        3
      )
      expect(result).toMatchObject({ idMappings: [], failedCount: 1 })
      expect(await db.select().from(schema.tags).where(drizzle.eq(schema.tags.userId, user))).toEqual([])
      vi.restoreAllMocks()
    })
  })
})

const EMPTY = { items: [], tags: [], lists: [], listItems: [], history: [] }
