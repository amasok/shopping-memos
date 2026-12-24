// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { SyncPushOperation } from "@/shared/schemas/sync"
import { afterRoundTrips } from "@/test/dbRace"
import { createE2eeFixture, e1g } from "@/test/e2eeDb"
import {
  accessOf,
  createDevice,
  encryptRows,
  identityInput,
  rotation,
  startInput,
  type TestDevice,
} from "@/test/groupKeyDevice"
import { GroupKeyService } from "../application/services/GroupKeyService"
import { GroupMigrationService } from "../application/services/GroupMigrationService"
import { IdentityKeyService } from "../application/services/IdentityKeyService"
import { generateGroupKey, type GroupKey } from "../domain/crypto"
import { DrizzleGroupKeyRepository } from "../infrastructure/DrizzleGroupKeyRepository"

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
  let keys: GroupKeyService
  let migration: GroupMigrationService
  let identities: IdentityKeyService
  let pushService: typeof import("@/modules/sync/application/services/SyncPushService").syncPushService
  let mergeService: typeof import("@/modules/sync/application/services/DataMergeService").dataMergeService
  let groupRepository: typeof import("@/modules/identity/infrastructure/repositories/DrizzleGroupRepository").groupRepository
  let fixture: ReturnType<typeof createE2eeFixture>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    const postgres = (await import("postgres")).default
    schema = await import("@/infrastructure/db/drizzle/schema")
    eq = (await import("drizzle-orm")).eq
    client = postgres(TEST_DB_URL!, { max: 10, prepare: false, onnotice: () => {} })
    db = (await import("drizzle-orm/postgres-js")).drizzle(client, { schema })
    const repository = new DrizzleGroupKeyRepository(db)
    keys = new GroupKeyService({ repository, canStart: () => true })
    migration = new GroupMigrationService({ repository })
    identities = new IdentityKeyService({ repository })
    // アプリの db は別の接続なので、上のサービスとは本当に同時に動く
    pushService = (await import("@/modules/sync/application/services/SyncPushService")).syncPushService
    mergeService = (await import("@/modules/sync/application/services/DataMergeService")).dataMergeService
    groupRepository = (await import("@/modules/identity/infrastructure/repositories/DrizzleGroupRepository"))
      .groupRepository
    fixture = createE2eeFixture(db)
  })

  afterAll(async () => {
    await fixture?.cleanup()
    await client?.end()
  })

  const groupOf = async (id: string) => (await db.select().from(schema.groups).where(eq(schema.groups.id, id)))[0]

  async function device(): Promise<TestDevice> {
    const created = await createDevice(db, await fixture.user("migrated"))
    await identities.registerIdentity(created.userId, await identityInput(created))
    return created
  }

  async function startedGroup(rowSets = 3) {
    const [a, b] = [await device(), await device()]
    const groupId = await fixture.group(a.userId, b.userId)
    const rows = []
    for (let i = 0; i < rowSets; i++) rows.push(await fixture.rows(b.userId, groupId, PLAIN))
    const key = generateGroupKey(groupId, 1)
    await keys.start(a.userId, await startInput(key, a, [b]))
    return { a, b, groupId, key, rows }
  }

  async function encryptedRows(by: TestDevice, key: GroupKey) {
    const access = await accessOf(key)
    const { rows } = await migration.pendingRows(by.userId, access, 100)
    return { access, rows: (await encryptRows(key, rows)) as never as Parameters<typeof migration.reencrypt>[2] }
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

  it("切り替えの開始と平文の push が重なっても、止まらず、操作は当たる", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const [a, b] = [await device(), await device()]
      const groupId = await fixture.group(a.userId, b.userId)
      const rows = await fixture.rows(a.userId, groupId, PLAIN)
      const input = await startInput(generateGroupKey(groupId, 1), a, [b])
      const operations = [
        op({ entity: "item", type: "update", entityId: rows.item, patch: { name: PLAIN } }),
        op({ entity: "item", type: "create", entityId: crypto.randomUUID(), patch: { name: PLAIN, groupId } }),
      ]
      const [started, pushed] = await Promise.allSettled([
        afterRoundTrips(db, i % 4).then(() => keys.start(a.userId, input)),
        pushService.push(b.userId, operations, 4),
      ])
      expectOnly([started, pushed], [])
      if (pushed.status === "fulfilled") expect(pushed.value.results.map((r) => r.status)).toEqual(["applied", "applied"])
    }
  })

  it("入れ替えと前の鍵の push が重なっても、止まらず、当たるか断られるかのどちらかになる", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const { a, b, groupId, key, rows } = await startedGroup(1)
      const { next, input } = await rotation(key, a, [b])
      const operations = Array.from({ length: 4 }, () =>
        op({ entity: "item", type: "update", entityId: rows[0].item, patch: { name: e1g(key.keyId) } })
      )
      const [rotated, pushed] = await Promise.all([
        afterRoundTrips(db, i).then(() => keys.rotate(a.userId, input)),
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

  it("暗号化し直しどうし（名前を含む・含まない）と完了が重なっても、止まらず、各行は 1 回だけ書かれる", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const { a, b, groupId, key } = await startedGroup()
      const mine = await encryptedRows(a, key)
      const theirs = await encryptedRows(b, key)
      const withoutName = theirs.rows.filter((row) => row.table !== "groups").reverse()
      const results = await Promise.allSettled([
        migration.reencrypt(a.userId, mine.access, mine.rows),
        migration.reencrypt(b.userId, theirs.access, withoutName),
        migration.reencrypt(b.userId, theirs.access, theirs.rows),
        migration.complete(b.userId, theirs.access),
      ])
      expectOnly(results, ["E2EE_MIGRATION_INCOMPLETE"])
      const updated = results.slice(0, 3).map((r) => (r.status === "fulfilled" ? (r.value as { updated: number }).updated : 0))
      expect(updated.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(mine.rows.length)
      // 飛ばした行は、読み直せば書ける
      const rest = await encryptedRows(a, key)
      if (rest.rows.length > 0) await migration.reencrypt(a.userId, rest.access, rest.rows)
      await migration.complete(a.userId, rest.access)
      expect(await plaintextIn(groupId)).toEqual([])
    }
  })

  it("入れ替えと暗号化し直しが重なっても、止まらず、前の鍵の入力は鍵が古いと断られる", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const { a, b, key } = await startedGroup()
      const theirs = await encryptedRows(b, key)
      const { input } = await rotation(key, a, [b])
      const results = await Promise.allSettled([
        afterRoundTrips(db, i % 4).then(() => keys.rotate(a.userId, input)),
        migration.reencrypt(b.userId, theirs.access, theirs.rows),
      ])
      expect(results[0].status).toBe("fulfilled")
      expectOnly(results, ["E2EE_GROUP_KEY_OUTDATED"])
    }
  })

  it("買い物の完了と暗号化し直しが重なっても、デッドロックにならない", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const { a, b, groupId, key, rows } = await startedGroup()
      await db.update(schema.listItems).set({ checked: true }).where(eq(schema.listItems.listId, rows[0].list))
      const mine = await encryptedRows(a, key)
      const finish = op({
        entity: "list",
        type: "finishShopping",
        entityId: rows[0].list,
        patch: { location: e1g(key.keyId), itemIds: rows.map((r) => r.item), checkedEntryIds: [rows[0].listItem] },
      })
      const results = await Promise.allSettled([
        afterRoundTrips(db, i % 4).then(() => pushService.push(b.userId, [finish], 4)),
        migration.reencrypt(a.userId, mine.access, mine.rows),
      ])
      expectOnly(results, [])
      if (results[0].status === "fulfilled") expect(results[0].value.results[0]).toMatchObject({ status: "applied" })
      const rest = await encryptedRows(a, key)
      if (rest.rows.length > 0) await migration.reencrypt(a.userId, rest.access, rest.rows)
      await migration.complete(a.userId, rest.access)
      expect(await plaintextIn(groupId)).toEqual([])
    }
  })

  it("切り替えの完了と、平文の取り込み・名前の書き換えが重なっても、切り替え済みのグループに平文は残らない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    for (let i = 0; i < ROUNDS * 2; i++) {
      const { a, b, groupId, key, rows } = await startedGroup(1)
      const mine = await encryptedRows(a, key)
      await migration.reencrypt(a.userId, mine.access, mine.rows)
      const entry = {
        id: crypto.randomUUID(), listId: rows[0].list, name: PLAIN, quantity: 1, tagIds: [], checked: false, createdAt: new Date(),
      }
      const rename = op({ entity: "list", type: "update", entityId: rows[0].list, patch: { name: PLAIN } })
      const results = await Promise.allSettled([
        afterRoundTrips(db, (i % 5) * 3).then(() => migration.complete(a.userId, mine.access)),
        mergeService.merge(b.userId, { ...EMPTY, listItems: [entry] }, undefined, 4),
        pushService.push(b.userId, [rename], 4),
      ])
      expectOnly(results, ["E2EE_MIGRATION_INCOMPLETE"])
      const merged = results[1]
      expect(merged.status === "fulfilled" && merged.value).toMatchObject({ fatal: false })
      if (results[0].status === "fulfilled") expect(await plaintextIn(groupId)).toEqual([])
      else expect((await groupOf(groupId)).migratedAt).toBeNull()
    }
    vi.restoreAllMocks()
  })

  it("グループの削除と、入れ替え・push・暗号化し直しが重なっても、止まらず、グループの行は残らない", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const { a, b, groupId, key, rows } = await startedGroup()
      const mine = await encryptedRows(a, key)
      const { input } = await rotation(key, a, [b])
      const operation = op({ entity: "item", type: "update", entityId: rows[0].item, patch: { name: e1g(key.keyId) } })
      const results = await Promise.allSettled([
        afterRoundTrips(db, i % 4).then(() => groupRepository.delete(groupId)),
        keys.rotate(a.userId, input),
        pushService.push(b.userId, [operation], 4),
        migration.reencrypt(a.userId, mine.access, mine.rows),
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
      const { a, b, key } = await startedGroup(1)
      const again = await createDevice(db, b.userId)
      const { next, input } = await rotation(key, a, [b])
      const register = await identityInput(again, { previousPublicKey: b.identity.publicKey })
      const [rotated, registered] = await Promise.allSettled([
        keys.rotate(a.userId, input),
        identities.registerIdentity(b.userId, register),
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
