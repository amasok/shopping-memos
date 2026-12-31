// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { SyncPushOperation } from "@/shared/schemas/sync"
import { createE2eeFixture, e1, e1g, type KeyState } from "@/test/e2eeDb"

/**
 * グループの鍵の値（`e1.g`）が、個人の行と、DB に直接入れた平文のグループの行に、どの経路・どの列からも
 * 入らないこと（#300 の 1.5。#438）
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const NOW = new Date("2026-01-01T00:00:00.000Z")
/** この値だけを探せるように、ほかのテストと違う鍵の ID にする */
const KEY_ID = "ATTACKatack_-300"
const G = e1g(KEY_ID)
const STATES: KeyState[] = ["noKeys", "ready", "encrypting", "migrated"]

describe.skipIf(!TEST_DB_URL)("e1.g の値の持ち込み（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let drizzle: typeof import("drizzle-orm")
  let pushService: typeof import("../application/services/SyncPushService").syncPushService
  let mergeService: typeof import("../application/services/DataMergeService").dataMergeService
  let migration: import("@/modules/e2ee/application/services/MigrationService").MigrationService
  let fixture: ReturnType<typeof createE2eeFixture>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    drizzle = await import("drizzle-orm")
    pushService = (await import("../application/services/SyncPushService")).syncPushService
    mergeService = (await import("../application/services/DataMergeService")).dataMergeService
    const { MigrationService } = await import("@/modules/e2ee/application/services/MigrationService")
    const { DrizzleKeySetRepository } = await import("@/modules/e2ee/infrastructure/DrizzleKeySetRepository")
    migration = new MigrationService({ repository: new DrizzleKeySetRepository(db) })
    fixture = createE2eeFixture(db)
  })

  afterAll(async () => {
    await fixture?.cleanup()
  })

  /** 利用者の行のどこにも `e1.g` の値がないこと（断った操作の記録には、`e1.p` と同じく暗号文が残る） */
  async function expectNoGroupValue(userId: string) {
    const stored = await Promise.all(
      [schema.items, schema.tags, schema.shoppingLists, schema.listItems].map((table) =>
        db.select().from(table).where(drizzle.eq(table.userId, userId))
      )
    )
    expect(JSON.stringify(stored)).not.toContain(KEY_ID)
  }

  const op = (over: Partial<SyncPushOperation> & Pick<SyncPushOperation, "entity" | "type">): SyncPushOperation => ({
    opId: crypto.randomUUID(),
    entityId: crypto.randomUUID(),
    clientTime: NOW.toISOString(),
    ...over,
  })

  describe.each(STATES)("%s の利用者", (state) => {
    it.each(["個人", "グループ"])("sync.push は、%sのどの表の名前・メモ・購入場所にも e1.g を入れない", async (scope) => {
      const user = await fixture.user(state)
      const groupId = scope === "グループ" ? await fixture.plainGroup(user) : undefined
      const name = state === "migrated" && !groupId ? e1() : "牛乳"
      const own = await fixture.rows(user, groupId ?? null, name)
      const operations = [
        op({ entity: "item", type: "create", patch: { name: G, groupId } }),
        op({ entity: "item", type: "create", patch: { name, memo: G, groupId } }),
        op({ entity: "tag", type: "create", patch: { name: G, groupId } }),
        op({ entity: "list", type: "create", patch: { name: G, groupId } }),
        op({ entity: "listItem", type: "create", patch: { listId: own.list, name: G } }),
        op({ entity: "listItem", type: "create", patch: { listId: own.list, name, memo: G } }),
        op({ entity: "item", type: "update", entityId: own.item, patch: { name: G } }),
        op({ entity: "item", type: "update", entityId: own.item, patch: { memo: G } }),
        op({ entity: "tag", type: "update", entityId: own.tag, patch: { name: G } }),
        op({ entity: "list", type: "update", entityId: own.list, patch: { name: G } }),
        op({ entity: "list", type: "update", entityId: own.list, patch: { location: G } }),
        op({ entity: "listItem", type: "update", entityId: own.listItem, patch: { memo: G } }),
        op({
          entity: "list",
          type: "finishShopping",
          entityId: own.list,
          patch: { location: G, itemIds: [], checkedEntryIds: [own.listItem] },
        }),
      ]
      for (const operation of operations) {
        const [result] = (await pushService.push(user, [operation], groupId ? 4 : 3)).results
        expect(result.status, `${operation.entity} ${operation.type} ${Object.keys(operation.patch!)}`).not.toBe(
          "applied"
        )
      }
      await expectNoGroupValue(user)
    })

    it.each(["個人", "グループ"])("sync.merge は、%sのリストがあっても、どの種類の値にも e1.g を入れない", async (scope) => {
      const user = await fixture.user(state)
      const groupId = scope === "グループ" ? await fixture.plainGroup(user) : null
      // 商品・タグ・リストは個人の行になり、リストの商品・履歴は、指しているリストのスコープで決まる
      const personalName = state === "migrated" ? e1() : "牛乳"
      const name = groupId ? "牛乳" : personalName
      const own = await fixture.rows(user, groupId, name)
      const base = { quantity: 1, tagIds: [], createdAt: NOW }
      const id = () => crypto.randomUUID()
      const list = { status: "completed" as const, createdAt: NOW }
      const data = {
        items: [{ ...base, id: id(), name: G }, { ...base, id: id(), name: personalName, memo: G }],
        tags: [{ id: id(), name: G, createdAt: NOW }],
        lists: [{ ...list, id: id(), name: G }, { ...list, id: id(), name: personalName, location: G }],
        listItems: [
          { ...base, id: id(), listId: own.list, name: G, checked: false },
          { ...base, id: id(), listId: own.list, name, memo: G, checked: false },
        ],
        history: [{ id: id(), listId: own.list, location: G, purchasedAt: NOW }],
      }
      const result = await mergeService.merge(user, data, undefined, groupId ? 4 : 3)
      expect(result.fatal).toBe(false)
      expect(result.mergedCounts).toEqual({ items: 0, tags: 0, lists: 0, listItems: 0, history: 0 })
      expect(result.failedCount).toBe(8)
      await expectNoGroupValue(user)
    })
  })

  it("ほかの人のタグと ID が重なる e1.g の名前は、新しい ID でも作らない", async () => {
    const [victim, attacker] = [await fixture.user(), await fixture.user()]
    const theirs = await fixture.rows(victim, null, "牛乳")
    const data = { items: [], lists: [], listItems: [], history: [], tags: [{ id: theirs.tag, name: G, createdAt: NOW }] }
    const result = await mergeService.merge(attacker, data, undefined, 3)
    expect(result.idMappings).toEqual([])
    await expectNoGroupValue(attacker)
    await expectNoGroupValue(victim)
  })

  it("e2ee.reencrypt は、個人の行のどの列にも e1.g を書かない（正しい列と混ぜても行ごと飛ばす）", async () => {
    const user = await fixture.user("encrypting")
    const own = await fixture.rows(user, null, "牛乳")
    const pending = (await migration.pendingRows(user, 100)).rows
    expect(pending).toHaveLength(4)
    for (const values of [{ name: G }, { name: e1(), memo: G }]) {
      const rows = [
        { table: "items" as const, id: own.item, baseUpdatedAt: "", values },
        { table: "list_items" as const, id: own.listItem, baseUpdatedAt: "", values },
        { table: "tags" as const, id: own.tag, baseUpdatedAt: "", values: { name: G } },
        { table: "shopping_lists" as const, id: own.list, baseUpdatedAt: "", values: { name: e1(), location: G } },
      ].map((row) => ({ ...row, baseUpdatedAt: pending.find((p) => p.id === row.id)!.updatedAt }))
      expect(await migration.reencrypt(user, rows)).toEqual({ updated: 0, skipped: 4 })
    }
    await expectNoGroupValue(user)
  })
})
