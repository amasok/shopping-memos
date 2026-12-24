// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { sql } from "drizzle-orm"
import { createE2eeFixture, e1, rolledBack } from "@/test/e2eeDb"
import type { MergeData } from "@/shared/schemas/sync"

/**
 * sync.merge が残す同期の記録（sync_operations）を実 DB で確かめる（#90・#116・#388）。
 * 記録は取り込めた分だけ増え、失敗した分・取り込み済みの分は残らない。時間の上限を超えたら、行も記録も残らない（#404）
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const PROTOCOL_VERSION = 4
const createdAt = new Date("2026-03-01T09:00:00Z")
const id = () => crypto.randomUUID()

describe.skipIf(!TEST_DB_URL)("sync.merge の同期の記録（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let eq: typeof import("drizzle-orm").eq
  let mergeService: typeof import("../application/services/DataMergeService").dataMergeService
  let fixture: ReturnType<typeof createE2eeFixture>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    eq = (await import("drizzle-orm")).eq
    mergeService = (await import("../application/services/DataMergeService")).dataMergeService
    fixture = createE2eeFixture(db)
  })

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {})
  })

  afterAll(async () => {
    await fixture?.cleanup()
  })

  const merge = (userId: string, data: Partial<MergeData>) =>
    mergeService.merge(
      userId,
      { items: [], tags: [], lists: [], listItems: [], history: [], ...data },
      undefined,
      PROTOCOL_VERSION
    )

  /** 利用者の記録を「種類:操作:行の ID」で返す（順は問わない） */
  const logOf = async (userId: string) =>
    (await db.select().from(schema.syncOperations).where(eq(schema.syncOperations.userId, userId)))
      .map((row) => `${row.entity}:${row.operation}:${row.entityId}`)
      .sort()

  const tag = (tagId: string, name = "タグ") => ({ id: tagId, name, createdAt })
  const item = (itemId: string, tagIds: string[] = [], name = "牛乳") => ({ id: itemId, name, quantity: 1, tagIds, createdAt })
  const listItem = (listItemId: string, listId: string) => ({
    id: listItemId, listId, name: "卵", quantity: 1, tagIds: [], checked: false, createdAt,
  })

  it("重複 ID のタグがあっても、記録は取り込めた分だけ増える（#90）", async () => {
    const user = await fixture.user()
    const [dup, newTag, newItem] = [id(), id(), id()]
    await merge(user, { tags: [tag(dup)] })

    const result = await merge(user, { tags: [tag(dup), tag(newTag, "新規")], items: [item(newItem, [newTag])] })

    expect(result).toMatchObject({ success: true, alreadyMergedCount: 1, failedCount: 0 })
    expect(await logOf(user)).toEqual([`tag:create:${dup}`, `tag:create:${newTag}`, `item:create:${newItem}`].sort())
  })

  it("分割して送った分は 1 件ずつ記録し、送り直しでは履歴の更新だけが増える（#116）", async () => {
    const user = await fixture.user()
    const [tagId, itemId, listId, first, second] = [id(), id(), id(), id(), id()]
    const chunks: Partial<MergeData>[] = [
      { tags: [tag(tagId)], items: [item(itemId, [tagId])] },
      { lists: [{ id: listId, name: "リスト", status: "in_progress", createdAt }], listItems: [listItem(first, listId)] },
      { listItems: [listItem(second, listId)], history: [{ id: id(), listId, purchasedAt: createdAt }] },
    ]
    const sendAll = async () => {
      const already: number[] = []
      for (const chunk of chunks) {
        const result = await merge(user, chunk)
        expect(result.failedCount).toBe(0)
        already.push(result.alreadyMergedCount)
      }
      return already
    }
    const expected = [
      `tag:create:${tagId}`,
      `item:create:${itemId}`,
      `list:create:${listId}`,
      `listItem:create:${first}`,
      `listItem:create:${second}`,
      `list:update:${listId}`,
    ]

    expect(await sendAll()).toEqual([0, 0, 0])
    expect(await logOf(user)).toEqual([...expected].sort())

    expect(await sendAll()).toEqual([2, 2, 1])
    expect(await logOf(user)).toEqual([...expected, `list:update:${listId}`].sort())
  })

  it("ほかの利用者の ID と重なった分は、失敗にして記録に残さない（#116・#299）", async () => {
    const [owner, user] = [await fixture.user("migrated"), await fixture.user("migrated")]
    const [tagId, itemId, listId, newTag, newItem] = [id(), id(), id(), id(), id()]
    const list = { id: listId, name: e1(), status: "in_progress" as const, createdAt }
    await merge(owner, { tags: [tag(tagId, e1())], items: [item(itemId, [], e1())], lists: [list] })
    const ownerLog = await logOf(owner)
    expect(ownerLog).toHaveLength(3)

    const result = await merge(user, {
      tags: [tag(tagId, e1()), tag(newTag, e1())],
      items: [item(itemId, [], e1()), item(newItem, [newTag], e1())],
      lists: [list],
    })

    expect(result).toMatchObject({ failedCount: 3, alreadyMergedCount: 0, idMappings: [] })
    expect(await logOf(user)).toEqual([`tag:create:${newTag}`, `item:create:${newItem}`].sort())
    expect(await logOf(owner)).toEqual(ownerLog)
  })

  describe("時間の上限（#404）", () => {
    const limited = async (limits: { totalMs?: number; statementMs?: number }) => {
      const { DataMergeService } = await import("../application/services/DataMergeService")
      return new DataMergeService({ totalMs: 45_000, statementMs: 30_000, idleMs: 10_000, ...limits })
    }
    const dataOf = (tagId: string, itemId: string, nextId: string): MergeData => ({
      tags: [tag(tagId)], items: [item(itemId, [tagId]), item(nextId)], lists: [], listItems: [], history: [],
    })
    const itemIdsOf = async (userId: string) =>
      (await db.select().from(schema.items).where(eq(schema.items.userId, userId))).map((row) => row.id).sort()

    it("上限を超えたら何も残さず、やり直すと 1 度だけ入る", async () => {
      const user = await fixture.user()
      const [tagId, itemId, nextId] = [id(), id(), id()]
      const data = dataOf(tagId, itemId, nextId)

      // 上限を 0 にすると、必ず超える
      const service = await limited({ totalMs: 0 })
      await expect(service.merge(user, data, undefined, PROTOCOL_VERSION)).rejects.toThrow("取り消しました")
      expect(await itemIdsOf(user)).toEqual([])
      expect(await logOf(user)).toEqual([])

      expect(await merge(user, data)).toMatchObject({ success: true, mergedCounts: { tags: 1, items: 2 } })
      expect(await merge(user, data)).toMatchObject({ alreadyMergedCount: 3, failedCount: 0 })
      expect(await itemIdsOf(user)).toEqual([itemId, nextId].sort())
      expect(await logOf(user)).toHaveLength(3)
    })

    it("1 つの SQL がロックを待って時間切れになったら、全体を取り消し、設定は次のトランザクションに残らない", async () => {
      const user = await fixture.user()
      const [tagId, itemId, nextId] = [id(), id(), id()]
      const { default: postgres } = await import("postgres")
      const { drizzle } = await import("drizzle-orm/postgres-js")
      // ほかの接続が、同じ ID の行を確定せずに持っている間に取り込む
      const client = postgres(TEST_DB_URL!, { max: 1, prepare: false, onnotice: () => {} })
      try {
        await rolledBack(drizzle(client, { schema }), async (tx) => {
          await tx.insert(schema.items).values({ id: itemId, name: "先客", userId: user })
          const service = await limited({ statementMs: 200 })
          await expect(service.merge(user, dataOf(tagId, itemId, nextId), undefined, PROTOCOL_VERSION)).rejects.toThrow("取り消しました")
        })
      } finally {
        await client.end()
      }
      expect(await itemIdsOf(user)).toEqual([])
      expect(await logOf(user)).toEqual([])
      const [setting] = await db.execute<{ value: string }>(sql`SELECT current_setting('statement_timeout') AS value`)
      expect(setting.value).not.toBe("200ms")

      expect(await merge(user, dataOf(tagId, itemId, nextId))).toMatchObject({ success: true, mergedCounts: { tags: 1, items: 2 } })
    })
  })
})
