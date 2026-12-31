// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { TEXT_BYTE_LIMITS } from "@/shared/schemas/e2ee"
import type { SyncPushOperation } from "@/shared/schemas/sync"
import { createE2eeFixture, e1, e1g } from "@/test/e2eeDb"

/**
 * 暗号化したグループの同期の受け付け（#300 の 1.5）を壊しにいく。平文のグループが残っていても、平文が
 * 増えないこと（#438）も確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const PLAIN = "牛乳"
const EMPTY = { items: [], tags: [], lists: [], listItems: [], history: [] }

describe.skipIf(!TEST_DB_URL)("暗号化したグループの同期の攻撃（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let eq: typeof import("drizzle-orm").eq
  let and: typeof import("drizzle-orm").and
  let pushService: typeof import("../application/services/SyncPushService").syncPushService
  let pullService: typeof import("../application/services/SyncPullService").syncPullService
  let mergeService: typeof import("../application/services/DataMergeService").dataMergeService
  let fixture: ReturnType<typeof createE2eeFixture>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    ;({ eq, and } = await import("drizzle-orm"))
    pushService = (await import("../application/services/SyncPushService")).syncPushService
    pullService = (await import("../application/services/SyncPullService")).syncPullService
    mergeService = (await import("../application/services/DataMergeService")).dataMergeService
    fixture = createE2eeFixture(db)
  })

  afterAll(async () => {
    await fixture?.cleanup()
  })

  const newKeyId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 16)
  const op = (over: Partial<SyncPushOperation> & Pick<SyncPushOperation, "entity" | "type">): SyncPushOperation => ({
    opId: crypto.randomUUID(),
    entityId: crypto.randomUUID(),
    clientTime: new Date().toISOString(),
    ...over,
  })
  const push1 = async (userId: string, operation: SyncPushOperation, version = 4) =>
    (await pushService.push(userId, [operation], version)).results[0]
  const itemRow = async (id: string) => (await db.select().from(schema.items).where(eq(schema.items.id, id)))[0]
  const logOf = async (opId: string) =>
    (await db.select().from(schema.syncOperations).where(eq(schema.syncOperations.id, opId)))[0].payload
  const listItemsOf = (listId: string) => db.select().from(schema.listItems).where(eq(schema.listItems.listId, listId))
  const guestListItem = (listId: string, name: string) => ({
    id: crypto.randomUUID(), listId, name, quantity: 1, tagIds: [], checked: false, createdAt: new Date(),
  })

  async function encryptedGroup(state: "switching" | "encrypted" = "encrypted") {
    const [user, member] = [await fixture.user("migrated"), await fixture.user("migrated")]
    const groupId = await fixture.plainGroup(user, member)
    const keyId = newKeyId()
    const rows = await fixture.rows(user, groupId, e1g(keyId))
    const now = new Date()
    await db.insert(schema.e2eeGroupKeys).values({ id: keyId, groupId, version: 1, accessHash: "h", createdBy: user })
    await db
      .update(schema.groups)
      .set({ currentKeyId: keyId, encryptionStartedAt: now, migratedAt: state === "encrypted" ? now : null })
      .where(eq(schema.groups.id, groupId))
    return { user, member, groupId, keyId, rows }
  }

  it("抜けた人は、今の鍵の値でも push・merge で書けず、pull にも出ない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { member, groupId, keyId, rows } = await encryptedGroup()
    await db
      .delete(schema.groupMembers)
      .where(and(eq(schema.groupMembers.groupId, groupId), eq(schema.groupMembers.userId, member)))
    for (const operation of [
      op({ entity: "item", type: "update", entityId: rows.item, patch: { name: e1g(keyId, 41) } }),
      op({ entity: "item", type: "delete", entityId: rows.item }),
      op({ entity: "item", type: "create", patch: { name: e1g(keyId), groupId } }),
      op({ entity: "listItem", type: "create", patch: { name: e1g(keyId), listId: rows.list } }),
    ]) {
      expect((await push1(member, operation)).status).toBe("rejected")
    }
    const merged = await mergeService.merge(member, { ...EMPTY, listItems: [guestListItem(rows.list, e1g(keyId))] }, undefined, 4)
    expect(merged.failedCount).toBe(1)
    expect(await itemRow(rows.item)).toMatchObject({ name: e1g(keyId), deletedAt: null })
    expect(await listItemsOf(rows.list)).toHaveLength(1)
    const page = await pullService.pull(member, undefined, 4)
    expect(page.changes.items).toEqual([])
    expect(page.groupStates).toEqual([])
    vi.restoreAllMocks()
  })

  it("両方のメンバーでも、別のグループの鍵の値は書けない", async () => {
    const mine = await encryptedGroup()
    const other = await encryptedGroup()
    await db
      .insert(schema.groupMembers)
      .values({ id: crypto.randomUUID(), groupId: other.groupId, userId: mine.user, role: "member" })
    const update = op({ entity: "item", type: "update", entityId: mine.rows.item, patch: { name: e1g(other.keyId) } })
    expect(await push1(mine.user, update)).toMatchObject({ status: "rejected", reason: "E2EE_GROUP_KEY_OUTDATED" })
    expect((await itemRow(mine.rows.item)).name).toBe(e1g(mine.keyId))
  })

  it("e1.g の値は、本体が列の上限ちょうどなら書け、1 バイト超えは断って記録に残さない", async () => {
    const { user, keyId, rows } = await encryptedGroup()
    for (const [field, limit] of [["name", TEXT_BYTE_LIMITS.itemName], ["memo", TEXT_BYTE_LIMITS.memo]] as const) {
      const update = (bytes: number) =>
        op({ entity: "item", type: "update", entityId: rows.item, patch: { [field]: e1g(keyId, bytes + 28) } })
      expect(await push1(user, update(limit))).toMatchObject({ status: "applied" })
      const over = update(limit + 1)
      expect(await push1(user, over)).toMatchObject({ status: "rejected", reason: "invalid_patch" })
      expect(await logOf(over.opId)).not.toContain(e1g(keyId, limit + 29))
    }
  })

  it.each(["switching", "encrypted"] as const)(
    "%s のグループの merge は、今の鍵の値だけを取り込み、断った平文も取り込んだ値も記録に残さない",
    async (state) => {
      vi.spyOn(console, "error").mockImplementation(() => {})
      const { user, keyId, rows } = await encryptedGroup(state)
      const sealed = guestListItem(rows.list, e1g(keyId))
      const history = [{ id: crypto.randomUUID(), listId: rows.list, purchasedAt: new Date(), location: PLAIN }] as never
      const listItems = [guestListItem(rows.list, PLAIN), sealed]
      const merged = await mergeService.merge(user, { ...EMPTY, listItems, history }, undefined, 4)
      expect(merged).toMatchObject({ failedCount: 2, fatal: false })
      expect((await listItemsOf(rows.list)).map((row) => row.id).sort()).toEqual([rows.listItem, sealed.id].sort())
      const logs = await db.select().from(schema.syncOperations).where(eq(schema.syncOperations.userId, user))
      expect(logs.length).toBeGreaterThan(0)
      expect(JSON.stringify(logs)).not.toContain(PLAIN)
      expect(JSON.stringify(logs)).not.toContain(keyId)
      vi.restoreAllMocks()
    }
  )

  // Scenario: グループの行に個人の鍵の値は書けない
  it("DB に直接入れた平文のグループには、平文も e1. の値も、push でも merge でも書けない（#438）", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const user = await fixture.user()
    const groupId = await fixture.plainGroup(user)
    const rows = await fixture.rows(user, groupId, PLAIN)
    const merge = (names: string[], version: number) =>
      mergeService.merge(user, { ...EMPTY, listItems: names.map((name) => guestListItem(rows.list, name)) }, undefined, version)
    for (const [name, reason] of [
      ["卵", "E2EE_PLAINTEXT_REJECTED"],
      [e1(), "E2EE_NOT_ALLOWED_IN_GROUP"],
      [e1g(), "E2EE_GROUP_KEY_OUTDATED"],
    ]) {
      const update = op({ entity: "item", type: "update", entityId: rows.item, patch: { name } })
      expect(await push1(user, update)).toMatchObject({ status: "rejected", reason })
      expect(await logOf(update.opId)).not.toContain(name)
    }
    await expect(merge(["塩"], 3)).rejects.toThrow()
    expect(await merge(["塩", e1(), e1g()], 4)).toMatchObject({ failedCount: 3, fatal: false })
    expect((await itemRow(rows.item)).name).toBe(PLAIN)
    expect((await listItemsOf(rows.list)).map((row) => row.name)).toEqual([PLAIN])
    const logs = await db.select().from(schema.syncOperations).where(eq(schema.syncOperations.userId, user))
    expect(JSON.stringify(logs)).not.toContain("塩")
    vi.restoreAllMocks()
  })
})
