// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { SyncPushOperation } from "@/shared/schemas/sync"
import { afterRoundTrips } from "@/test/dbRace"
import { createE2eeFixture, e1g } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { createDevice, identityInput, rotation } from "@/test/groupKeyDevice"

/**
 * グループの鍵の操作と、同期・取り込み・買い物の完了・グループの削除を同時に流し、
 * デッドロック（40P01）・平文の残り・壊れた組み合わせが出ないことを確かめる（#300）
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const PLAIN = "牛乳"
const ROUNDS = 10
const EMPTY = { items: [], tags: [], lists: [], listItems: [], history: [] }

describe.skipIf(!TEST_DB_URL)("グループの鍵の同時の操作の攻撃（実 DB、複数の接続）", () => {
  let client: import("postgres").Sql
  let db: import("@/infrastructure/db/drizzle/client").DrizzleDB
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let eq: typeof import("drizzle-orm").eq
  let pushService: typeof import("@/modules/sync/application/services/SyncPushService").syncPushService
  let mergeService: typeof import("@/modules/sync/application/services/DataMergeService").dataMergeService
  let groupRepository: typeof import("@/modules/identity/infrastructure/repositories/DrizzleGroupRepository").groupRepository
  let fixture: ReturnType<typeof createE2eeFixture>
  let groups: ReturnType<typeof createEncryptedGroups>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    const postgres = (await import("postgres")).default
    schema = await import("@/infrastructure/db/drizzle/schema")
    eq = (await import("drizzle-orm")).eq
    client = postgres(TEST_DB_URL!, { max: 10, prepare: false, onnotice: () => {} })
    db = (await import("drizzle-orm/postgres-js")).drizzle(client, { schema })
    // アプリの db は別の接続なので、groups.keys などとは本当に同時に動く
    pushService = (await import("@/modules/sync/application/services/SyncPushService")).syncPushService
    mergeService = (await import("@/modules/sync/application/services/DataMergeService")).dataMergeService
    groupRepository = (await import("@/modules/identity/infrastructure/repositories/DrizzleGroupRepository"))
      .groupRepository
    fixture = createE2eeFixture(db)
    groups = createEncryptedGroups(db, fixture)
  })

  afterAll(async () => {
    await fixture?.cleanup()
    await client?.end()
  })

  const groupOf = async (id: string) => (await db.select().from(schema.groups).where(eq(schema.groups.id, id)))[0]

  /** b の作った行のある、2 人のグループ */
  async function sharedGroup(rowSets = 1) {
    const rows: Awaited<ReturnType<typeof fixture.rows>>[] = []
    const { devices, groupId, key } = await groups.encrypted(2, async (id, [, member]) => {
      for (let i = 0; i < rowSets; i++) rows.push(await fixture.rows(member.userId, id, PLAIN))
    })
    const [a, b] = devices
    return { a, b, groupId, key, rows }
  }

  const op = (over: Partial<SyncPushOperation> & Pick<SyncPushOperation, "entity" | "type" | "entityId">): SyncPushOperation => ({
    opId: crypto.randomUUID(),
    clientTime: new Date().toISOString(),
    ...over,
  })

  /** グループの行に残っている平文の値（グループの名前も含む） */
  async function plaintextIn(groupId: string): Promise<string[]> {
    const lists = await db.select().from(schema.shoppingLists).where(eq(schema.shoppingLists.groupId, groupId))
    const values: (string | null)[] = [(await groupOf(groupId)).name]
    for (const item of await db.select().from(schema.items).where(eq(schema.items.groupId, groupId))) {
      values.push(item.name, item.memo)
    }
    for (const tag of await db.select().from(schema.tags).where(eq(schema.tags.groupId, groupId))) values.push(tag.name)
    for (const list of lists) {
      values.push(list.name, list.location)
      for (const row of await db.select().from(schema.listItems).where(eq(schema.listItems.listId, list.id))) {
        values.push(row.name, row.memo)
      }
    }
    return values.filter((value): value is string => value !== null && !value.startsWith("e1.g"))
  }

  /** どちらも失敗した理由が、想定したものだけか（40P01 などの DB のエラーは、そのまま落とす） */
  function expectOnly(results: PromiseSettledResult<unknown>[], codes: string[]) {
    for (const result of results) {
      if (result.status === "fulfilled") continue
      if (!codes.includes(result.reason?.code)) throw result.reason
    }
  }

  it("入れ替えと前の鍵の push が重なっても、止まらず、当たるか断られるかのどちらかになる", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const { a, b, groupId, key, rows } = await sharedGroup()
      const { next, input } = await rotation(key, a, [b])
      const operations = Array.from({ length: 4 }, () =>
        op({ entity: "item", type: "update", entityId: rows[0].item, patch: { name: e1g(key.keyId) } })
      )
      const [rotated, pushed] = await Promise.all([
        afterRoundTrips(db, i).then(() => groups.keys.rotate(a.userId, input)),
        pushService.push(b.userId, operations, 4),
      ])
      expect(rotated.keyId).toBe(next.keyId)
      for (const result of pushed.results) {
        expect(["applied", "rejected:E2EE_GROUP_KEY_OUTDATED"]).toContain(
          result.reason ? `${result.status}:${result.reason}` : result.status
        )
      }
      // 一度断られた後に、当たることはない
      const statuses = pushed.results.map((r) => r.status)
      expect(statuses.lastIndexOf("applied")).toBeLessThan(
        statuses.includes("rejected") ? statuses.indexOf("rejected") : statuses.length
      )
      expect((await groupOf(groupId)).currentKeyId).toBe(next.keyId)
    }
  })

  it("買い物の完了と入れ替えが重なっても、デッドロックにならない", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const { a, b, key, rows } = await sharedGroup(3)
      await db.update(schema.listItems).set({ checked: true }).where(eq(schema.listItems.listId, rows[0].list))
      const { input } = await rotation(key, a, [b])
      const finish = op({
        entity: "list",
        type: "finishShopping",
        entityId: rows[0].list,
        patch: { location: e1g(key.keyId), itemIds: rows.map((r) => r.item), checkedEntryIds: [rows[0].listItem] },
      })
      const [pushed, rotated] = await Promise.all([
        afterRoundTrips(db, i % 4).then(() => pushService.push(b.userId, [finish], 4)),
        groups.keys.rotate(a.userId, input),
      ])
      expect(rotated.keyId).toBe(input.newKeyId)
      const [{ status, reason }] = pushed.results
      if (status !== "applied") expect({ status, reason }).toEqual({ status: "rejected", reason: "E2EE_GROUP_KEY_OUTDATED" })
    }
  })

  it("入れ替えと、平文の取り込み・名前の書き換えが重なっても、グループに平文は入らない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    for (let i = 0; i < ROUNDS; i++) {
      const { a, b, groupId, key, rows } = await sharedGroup()
      const { input } = await rotation(key, a, [b])
      const entry = {
        id: crypto.randomUUID(), listId: rows[0].list, name: PLAIN, quantity: 1, tagIds: [], checked: false, createdAt: new Date(),
      }
      const rename = op({ entity: "list", type: "update", entityId: rows[0].list, patch: { name: PLAIN } })
      const [rotated, merged, pushed] = await Promise.all([
        afterRoundTrips(db, (i % 5) * 3).then(() => groups.keys.rotate(a.userId, input)),
        mergeService.merge(b.userId, { ...EMPTY, listItems: [entry] }, undefined, 4),
        pushService.push(b.userId, [rename], 4),
      ])
      expect(rotated.keyId).toBe(input.newKeyId)
      expect(merged).toMatchObject({ fatal: false })
      expect(pushed.results[0]).toMatchObject({ status: "rejected", reason: "E2EE_PLAINTEXT_REJECTED" })
      expect(await plaintextIn(groupId)).toEqual([])
    }
    vi.restoreAllMocks()
  })

  it("グループの削除と、入れ替え・push が重なっても、止まらず、グループの行は残らない", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const { a, b, groupId, key, rows } = await sharedGroup(3)
      const { input } = await rotation(key, a, [b])
      const operation = op({ entity: "item", type: "update", entityId: rows[0].item, patch: { name: e1g(key.keyId) } })
      const results = await Promise.allSettled([
        afterRoundTrips(db, i % 4).then(() => groupRepository.delete(groupId)),
        groups.keys.rotate(a.userId, input),
        pushService.push(b.userId, [operation], 4),
      ])
      expectOnly(results, ["E2EE_GROUP_NOT_MEMBER", "E2EE_GROUP_KEY_OUTDATED"])
      expect(results[0].status).toBe("fulfilled")
      expect(await groupOf(groupId)).toBeUndefined()
      for (const { item } of rows) {
        const [row] = await db.select().from(schema.items).where(eq(schema.items.id, item))
        expect(row.groupId).toBeNull()
      }
    }
  })

  it("公開鍵の登録し直しと入れ替えが重なっても、前の公開鍵で包んだ sealed は残らない", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const { a, b, key } = await sharedGroup()
      const again = await createDevice(db, b.userId)
      const { next, input } = await rotation(key, a, [b])
      const register = await identityInput(again, { previousPublicKey: b.identity.publicKey })
      const [rotated, registered] = await Promise.allSettled([
        groups.keys.rotate(a.userId, input),
        groups.identities.registerIdentity(b.userId, register),
      ])
      expect(registered.status).toBe("fulfilled")
      expectOnly([rotated], ["E2EE_GROUP_MEMBERS_CHANGED"])
      const sealed = await db
        .select()
        .from(schema.e2eeGroupKeyWraps)
        .where(eq(schema.e2eeGroupKeyWraps.userId, b.userId))
      expect(sealed.filter((w) => w.sealed !== null && (w.keyId === key.keyId || w.keyId === next.keyId))).toEqual([])
    }
  })
})
