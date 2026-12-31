// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { waitUntilBlocked } from "@/test/dbRace"
import { createE2eeFixture, e1g } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { rotation, runReset } from "@/test/groupKeyDevice"
import type { GroupKeyService } from "../application/services/GroupKeyService"

/**
 * グループの鍵の入れ替え・メンバーの退出・作り直し・同期が重なったときのこと（#300）を、複数の接続の実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

const PLAIN = "牛乳"
const ROUNDS = 10

describe.skipIf(!TEST_DB_URL)("グループの鍵の同時の操作（実 DB、複数の接続）", () => {
  let client: import("postgres").Sql
  let db: import("@/infrastructure/db/drizzle/client").DrizzleDB
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let eq: typeof import("drizzle-orm").eq
  let keys: GroupKeyService
  let pushService: typeof import("@/modules/sync/application/services/SyncPushService").syncPushService
  let fixture: ReturnType<typeof createE2eeFixture>
  let groups: ReturnType<typeof createEncryptedGroups>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    const postgres = (await import("postgres")).default
    schema = await import("@/infrastructure/db/drizzle/schema")
    eq = (await import("drizzle-orm")).eq
    client = postgres(TEST_DB_URL!, { max: 10, prepare: false, onnotice: () => {} })
    db = (await import("drizzle-orm/postgres-js")).drizzle(client, { schema })
    fixture = createE2eeFixture(db)
    groups = createEncryptedGroups(db, fixture)
    keys = groups.keys
    // アプリの db は別の接続なので、上のサービスとは本当に同時に動く
    pushService = (await import("@/modules/sync/application/services/SyncPushService")).syncPushService
  })

  afterAll(async () => {
    await fixture?.cleanup()
    await client?.end()
  })

  const groupOf = async (id: string) => (await db.select().from(schema.groups).where(eq(schema.groups.id, id)))[0]
  const keysOf = (groupId: string) =>
    db.select().from(schema.e2eeGroupKeys).where(eq(schema.e2eeGroupKeys.groupId, groupId))
  const wrapsOf = (keyId: string) =>
    db.select().from(schema.e2eeGroupKeyWraps).where(eq(schema.e2eeGroupKeyWraps.keyId, keyId))

  it("入れ替えが同時に起きても鍵は 1 つで、2 人ともその鍵の包みを持つ", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const { devices, groupId, key } = await groups.encrypted(3)
      const [a, b, c] = devices
      await db.delete(schema.groupMembers).where(eq(schema.groupMembers.userId, b.userId))
      await db.update(schema.groups).set({ rotationNeededAt: new Date() }).where(eq(schema.groups.id, groupId))
      const [byA, byC] = [await rotation(key, a, [c]), await rotation(key, c, [a])]
      const results = await Promise.allSettled([keys.rotate(a.userId, byA.input), keys.rotate(c.userId, byC.input)])
      const won = results.findIndex((r) => r.status === "fulfilled")
      expect(results[1 - won]).toMatchObject({ status: "rejected", reason: { code: "E2EE_GROUP_KEY_OUTDATED" } })
      const winner = [byA, byC][won].next.keyId
      expect((await keysOf(groupId)).map((k) => k.version).sort()).toEqual([1, 2])
      expect(await groupOf(groupId)).toMatchObject({ currentKeyId: winner, rotationNeededAt: null })
      expect((await wrapsOf(winner)).map((w) => w.userId).sort()).toEqual([a.userId, c.userId].sort())
    }
  })

  /** 別の接続で work を流し、release を呼ぶまでコミットしない（エラーを渡すと、ロールバックする） */
  async function heldTransaction(work: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<unknown>) {
    let release: (error?: Error) => void = () => {}
    const held = new Promise<void>((resolve, reject) => (release = (error) => (error ? reject(error) : resolve())))
    let ready = () => {}
    const working = new Promise<void>((resolve) => (ready = resolve))
    const done = db.transaction(async (tx) => {
      await work(tx)
      ready()
      await held
    })
    await Promise.race([working, done])
    return { done, release }
  }

  const createItem = (groupId: string, name: string) => ({
    opId: crypto.randomUUID(), entity: "item" as const, entityId: crypto.randomUUID(), type: "create" as const,
    patch: { name, groupId }, clientTime: new Date().toISOString(),
  })

  it("入れ替えがグループの行をつかんでいる間、前の鍵の送信は待ち、終わった後に断られる", async () => {
    const { devices, groupId, key } = await groups.encrypted(1)
    const [a] = devices
    const next = "BBBBBBBBBBBBBBB2"
    const { done, release } = await heldTransaction(async (tx) => {
      await tx.select().from(schema.groups).where(eq(schema.groups.id, groupId)).for("update")
      await tx.update(schema.groups).set({ currentKeyId: next }).where(eq(schema.groups.id, groupId))
    })
    let settled = false
    const pushed = pushService.push(a.userId, [createItem(groupId, e1g(key.keyId))], 4).finally(() => (settled = true))
    await waitUntilBlocked(pushed)
    expect(settled).toBe(false)
    release()
    await done
    expect((await pushed).results[0]).toMatchObject({ status: "rejected", reason: "E2EE_GROUP_KEY_OUTDATED" })
    expect(await db.select().from(schema.items).where(eq(schema.items.groupId, groupId))).toEqual([])
  })

  it("グループを読んだ後に、そのグループのリストができたら、グループをロックし直してから決める", async () => {
    const { devices, groupId } = await groups.encrypted(1)
    const [a] = devices
    const listId = crypto.randomUUID()
    const create = { ...createItem(groupId, PLAIN), entity: "listItem" as const, patch: { name: PLAIN, listId } }
    // 同じ opId の記録をつかんで、送信を「グループを読んだ後・リストを読む前」で止める
    const { done, release } = await heldTransaction(async (tx) => {
      await tx.insert(schema.syncOperations).values({
        id: create.opId, userId: a.userId, entity: "listItem", entityId: create.entityId, operation: "create", payload: "{}",
      })
    })
    const pushed = pushService.push(a.userId, [create], 4)
    await waitUntilBlocked(pushed)
    await db.insert(schema.shoppingLists).values({ id: listId, name: "e1", groupId, userId: a.userId })
    release(new Error("rollback"))
    await expect(done).rejects.toThrow("rollback")
    expect((await pushed).results[0]).toMatchObject({ status: "rejected", reason: "E2EE_PLAINTEXT_REJECTED" })
    expect(await db.select().from(schema.listItems).where(eq(schema.listItems.listId, listId))).toEqual([])
  })

  it("入れ替えと作り直しが重なっても、開けない包みは入らない", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const { devices, groupId, key } = await groups.encrypted(2)
      const [a, b] = devices
      const { next, input } = await rotation(key, a, [b])
      const [rotated, reset] = await Promise.allSettled([keys.rotate(a.userId, input), runReset(db, b.userId)])
      expect(reset).toMatchObject({ status: "fulfilled", value: { generation: 2 } })
      // どちらが先でも、作り直した B あての包みは残らない
      const all = [...(await wrapsOf(key.keyId)), ...(await wrapsOf(next.keyId))]
      expect(all.filter((w) => w.userId === b.userId)).toEqual([])
      const current = rotated.status === "fulfilled" ? next : key
      if (rotated.status === "rejected") {
        expect(rotated.reason).toMatchObject({ code: "E2EE_GROUP_MEMBERS_CHANGED" })
      }
      expect((await groupOf(groupId)).currentKeyId).toBe(current.keyId)
      // 読み直した後は、B を鍵待ちとして進める
      const again = await rotation(current, a, [])
      await expect(keys.rotate(a.userId, again.input)).resolves.toEqual({ keyId: again.next.keyId })
    }
  })

  it("入れ替えと、メンバーが抜けるのが重なっても、止まらずに終わり、抜けた人の包みは残らず、次の入れ替えを待つ", async () => {
    const { groupRepository } = await import("@/modules/identity/infrastructure/repositories/DrizzleGroupRepository")
    for (let i = 0; i < ROUNDS; i++) {
      const { devices, groupId, key } = await groups.encrypted(2)
      const [a, b] = devices
      const { next, input } = await rotation(key, a, [b])
      const [rotated, left] = await Promise.allSettled([
        keys.rotate(a.userId, input),
        groupRepository.removeMember(groupId, b.userId, b.userId),
      ])
      expect(left.status).toBe("fulfilled")
      if (rotated.status === "rejected") {
        expect(rotated.reason).toMatchObject({ code: "E2EE_GROUP_MEMBERS_CHANGED" })
      }
      const group = await groupOf(groupId)
      expect(group.currentKeyId).toBe(rotated.status === "fulfilled" ? next.keyId : key.keyId)
      expect(group.rotationNeededAt).not.toBeNull()
      const all = [...(await wrapsOf(key.keyId)), ...(await wrapsOf(next.keyId))]
      expect(all.filter((w) => w.userId === b.userId)).toEqual([])
    }
  })
})
