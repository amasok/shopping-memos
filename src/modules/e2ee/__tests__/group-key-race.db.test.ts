// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createE2eeFixture } from "@/test/e2eeDb"
import {
  accessOf,
  createDevice,
  encryptRows,
  identityInput,
  rotation,
  runReset,
  startInput,
  type TestDevice,
} from "@/test/groupKeyDevice"
import { GroupKeyService } from "../application/services/GroupKeyService"
import { GroupMigrationService } from "../application/services/GroupMigrationService"
import { IdentityKeyService } from "../application/services/IdentityKeyService"
import { generateGroupKey } from "../domain/crypto"
import { DrizzleGroupKeyRepository } from "../infrastructure/DrizzleGroupKeyRepository"

/**
 * グループの切り替え・鍵の入れ替え・同期が重なったときのこと（#300）を、複数の接続の実 DB で確かめる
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
  let migration: GroupMigrationService
  let identities: IdentityKeyService
  let pushService: typeof import("@/modules/sync/application/services/SyncPushService").syncPushService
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
    fixture = createE2eeFixture(db)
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

  async function device(): Promise<TestDevice> {
    const created = await createDevice(db, await fixture.user("migrated"))
    await identities.registerIdentity(created.userId, await identityInput(created))
    return created
  }

  async function startedGroup(count: number) {
    const devices = await Promise.all(Array.from({ length: count }, () => device()))
    const groupId = await fixture.group(...devices.map((d) => d.userId))
    const key = generateGroupKey(groupId, 1)
    await keys.start(devices[0].userId, await startInput(key, devices[0], devices.slice(1)))
    return { devices, groupId, key }
  }

  it("2 台が同時に始めても鍵は 1 つ", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const [a, b] = [await device(), await device()]
      const groupId = await fixture.group(a.userId, b.userId)
      const [keyA, keyB] = [generateGroupKey(groupId, 1), generateGroupKey(groupId, 1)]
      const inputs = [await startInput(keyA, a, [b]), await startInput(keyB, b, [a])]
      const results = await Promise.allSettled([keys.start(a.userId, inputs[0]), keys.start(b.userId, inputs[1])])
      const won = results.findIndex((r) => r.status === "fulfilled")
      expect(results[1 - won]).toMatchObject({ status: "rejected", reason: { code: "E2EE_GROUP_ALREADY_STARTED" } })
      expect((await keysOf(groupId)).map((k) => k.id)).toEqual([inputs[won].keyId])
      expect((await groupOf(groupId)).currentKeyId).toBe(inputs[won].keyId)
      expect(await wrapsOf(inputs[won].keyId)).toHaveLength(2)
    }
  })

  it("入れ替えが同時に起きても鍵は 1 つで、2 人ともその鍵の包みを持つ", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const { devices, groupId, key } = await startedGroup(3)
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

  it("切り替えの完了と平文の作成が同時に届いても、切り替え済みのグループに平文は残らない", async () => {
    for (let i = 0; i < ROUNDS * 2; i++) {
      const { devices, groupId, key } = await startedGroup(2)
      const [a, b] = devices
      const access = await accessOf(key)
      const { rows } = await migration.pendingRows(a.userId, access, 100)
      await migration.reencrypt(a.userId, access, (await encryptRows(key, rows)) as never)
      const operation = {
        opId: crypto.randomUUID(), entity: "item" as const, entityId: crypto.randomUUID(), type: "create" as const,
        patch: { name: PLAIN, groupId }, clientTime: new Date().toISOString(),
      }
      // どちらが先になる場合も通るように、始める時刻をずらす
      const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
      const [completed, pushed] = await Promise.allSettled([
        wait((i % 5) * 3).then(() => migration.complete(a.userId, access)),
        pushService.push(b.userId, [operation], 4),
      ])
      if (pushed.status === "rejected") throw pushed.reason
      const items = await db.select().from(schema.items).where(eq(schema.items.groupId, groupId))
      if (completed.status === "fulfilled") {
        expect(pushed.value.results[0]).toMatchObject({ status: "rejected", reason: "E2EE_PLAINTEXT_REJECTED" })
        expect(items).toEqual([])
      } else {
        expect(completed.reason).toMatchObject({ code: "E2EE_MIGRATION_INCOMPLETE" })
        expect(pushed.value.results[0]).toMatchObject({ status: "applied" })
        expect((await groupOf(groupId)).migratedAt).toBeNull()
      }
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

  const createItem = (groupId: string) => ({
    opId: crypto.randomUUID(), entity: "item" as const, entityId: crypto.randomUUID(), type: "create" as const,
    patch: { name: PLAIN, groupId }, clientTime: new Date().toISOString(),
  })

  it("完了がグループの行をつかんでいる間、平文の送信は待ち、終わった後に断られる", async () => {
    const { devices, groupId } = await startedGroup(1)
    const [a] = devices
    const { done, release } = await heldTransaction(async (tx) => {
      await tx.select().from(schema.groups).where(eq(schema.groups.id, groupId)).for("update")
      await tx.update(schema.groups).set({ migratedAt: new Date() }).where(eq(schema.groups.id, groupId))
    })
    let settled = false
    const pushed = pushService.push(a.userId, [createItem(groupId)], 4).finally(() => (settled = true))
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(settled).toBe(false)
    release()
    await done
    expect((await pushed).results[0]).toMatchObject({ status: "rejected", reason: "E2EE_PLAINTEXT_REJECTED" })
  })

  it("グループを読んだ後に、そのグループのリストができたら、グループをロックし直してから決める", async () => {
    const { devices, groupId } = await startedGroup(1)
    const [a] = devices
    await db.update(schema.groups).set({ migratedAt: new Date() }).where(eq(schema.groups.id, groupId))
    const listId = crypto.randomUUID()
    const create = { ...createItem(groupId), entity: "listItem" as const, patch: { name: PLAIN, listId } }
    // 同じ opId の記録をつかんで、送信を「グループを読んだ後・リストを読む前」で止める
    const { done, release } = await heldTransaction(async (tx) => {
      await tx.insert(schema.syncOperations).values({
        id: create.opId, userId: a.userId, entity: "listItem", entityId: create.entityId, operation: "create", payload: "{}",
      })
    })
    const pushed = pushService.push(a.userId, [create], 4)
    await new Promise((resolve) => setTimeout(resolve, 200))
    await db.insert(schema.shoppingLists).values({ id: listId, name: "e1", groupId, userId: a.userId })
    release(new Error("rollback"))
    await expect(done).rejects.toThrow("rollback")
    expect((await pushed).results[0]).toMatchObject({ status: "rejected", reason: "E2EE_PLAINTEXT_REJECTED" })
    expect(await db.select().from(schema.listItems).where(eq(schema.listItems.listId, listId))).toEqual([])
  })

  it("途中の平文の書き込みがグループの行をつかんでいる間、完了は待ち、終わった後に平文を見つける", async () => {
    const { devices, groupId, key } = await startedGroup(1)
    const [a] = devices
    const access = await accessOf(key)
    const { rows } = await migration.pendingRows(a.userId, access, 100)
    await migration.reencrypt(a.userId, access, (await encryptRows(key, rows)) as never)
    const { lockGroupsForWrite } = await import("../infrastructure/groupEncryptionState")
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    let started = () => {}
    const locked = new Promise<void>((resolve) => (started = resolve))
    const write = db.transaction(async (tx) => {
      await lockGroupsForWrite(tx, [groupId])
      await tx.insert(schema.tags).values({ id: crypto.randomUUID(), name: PLAIN, groupId, userId: a.userId })
      started()
      await held
    })
    await locked
    let settled = false
    const complete = migration.complete(a.userId, access).finally(() => (settled = true))
    const checked = expect(complete).rejects.toMatchObject({ code: "E2EE_MIGRATION_INCOMPLETE" })
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(settled).toBe(false)
    release()
    await write
    await checked
  })

  it("入れ替えと作り直しが重なっても、開けない包みは入らない", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const { devices, groupId, key } = await startedGroup(2)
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

  it("切り替えを始めるのと、メンバーが抜けるのが重なっても、止まらずに終わる", async () => {
    const { groupRepository } = await import("@/modules/identity/infrastructure/repositories/DrizzleGroupRepository")
    for (let i = 0; i < ROUNDS; i++) {
      const [a, b] = [await device(), await device()]
      const groupId = await fixture.group(a.userId, b.userId)
      const input = await startInput(generateGroupKey(groupId, 1), a, [b])
      const [started, left] = await Promise.allSettled([
        keys.start(a.userId, input),
        groupRepository.removeMember(groupId, b.userId, b.userId),
      ])
      expect(left.status).toBe("fulfilled")
      // 切り替えの後に抜けたなら、鍵の入れ替えを待つ
      if (started.status === "fulfilled") expect((await groupOf(groupId)).rotationNeededAt).not.toBeNull()
      if (started.status === "rejected") {
        expect(started.reason).toMatchObject({ code: "E2EE_GROUP_MEMBERS_CHANGED" })
        expect((await groupOf(groupId)).encryptionStartedAt).toBeNull()
      }
    }
  })

  it("切り替えの完了と、メンバーの作り直しが、同じ操作の記録を消しても、デッドロックにならない", async () => {
    // 利用者の索引（user_id, synced_at）の順に消す計画を選ばせる。行の入った順（グループの側が消す順）とは逆になる
    const postgres = (await import("postgres")).default
    const application = `reversed_${crypto.randomUUID().slice(0, 8)}`
    const planned = postgres(TEST_DB_URL!, {
      max: 2, prepare: false, onnotice: () => {},
      connection: { application_name: application, enable_seqscan: "off", enable_bitmapscan: "off", jit: "off" } as never,
    })
    const plannedDb = (await import("drizzle-orm/postgres-js")).drizzle(planned, { schema })
    const { devices, groupId, key } = await startedGroup(2)
    const [a, b] = devices
    const access = await accessOf(key)
    const { rows } = await migration.pendingRows(a.userId, access, 100)
    await migration.reencrypt(a.userId, access, (await encryptRows(key, rows)) as never)
    const [entityId, now] = [crypto.randomUUID(), Date.now()]
    await db.insert(schema.items).values({ id: entityId, name: `e1.g${key.keyId}.${"A".repeat(40)}`, userId: a.userId, groupId })
    const operations = Array.from({ length: 9 }, (_, i) => ({
      id: crypto.randomUUID(), userId: b.userId, entity: "item", entityId, operation: "update", payload: "{}",
      syncedAt: new Date(now - i * 1000),
    }))
    await db.insert(schema.syncOperations).values(operations)
    try {
      const completing = new GroupMigrationService({ repository: new DrizzleGroupKeyRepository(plannedDb) })
      let results!: Promise<PromiseSettledResult<unknown>[]>
      // 真ん中の行を押さえて、両方が途中まで進んで待つのを確かめてから放す
      await client.begin(async (tx) => {
        await tx`SELECT id FROM sync_operations WHERE id = ${operations[4].id} FOR UPDATE`
        results = Promise.allSettled([completing.complete(a.userId, access), runReset(plannedDb, b.userId)])
        await expect
          .poll(
            async () =>
              (await client`SELECT 1 FROM pg_stat_activity WHERE application_name = ${application} AND wait_event_type = 'Lock'`).length,
            { timeout: 10_000 }
          )
          .toBe(2)
      })
      expect((await results).map((r) => r.status)).toEqual(["fulfilled", "fulfilled"])
      expect(await db.select().from(schema.syncOperations).where(eq(schema.syncOperations.userId, b.userId))).toEqual([])
    } finally {
      await planned.end()
    }
  })

  it("暗号化し直しと、同じ行のチェック・名前の変更が重なっても、デッドロックにならず、あとの変更が残る", async () => {
    const devices = [await device(), await device()]
    const [a, b] = devices
    const groupId = await fixture.group(a.userId, b.userId)
    const rowIds = await Promise.all(Array.from({ length: 5 }, () => fixture.rows(a.userId, groupId, PLAIN)))
    const key = generateGroupKey(groupId, 1)
    await keys.start(a.userId, await startInput(key, a, [b]))
    const access = await accessOf(key)
    const { rows } = await migration.pendingRows(a.userId, access, 100)
    const encrypted = (await encryptRows(key, rows)) as never
    const operations = rowIds.flatMap(({ item, listItem }) => [
      { entity: "item" as const, entityId: item, patch: { name: "豆乳" } },
      { entity: "listItem" as const, entityId: listItem, patch: { checked: true } },
    ])
    const [written, pushed] = await Promise.all([
      migration.reencrypt(a.userId, access, encrypted),
      pushService.push(
        b.userId,
        operations.map((o) => ({ ...o, opId: crypto.randomUUID(), type: "update" as const, clientTime: new Date().toISOString() })),
        4
      ),
    ])
    expect(written.updated + written.skipped).toBe(rows.length)
    expect(pushed.results.every((r) => r.status === "applied")).toBe(true)
    const items = await db.select().from(schema.items).where(eq(schema.items.groupId, groupId))
    expect(items.map((item) => item.name)).toEqual(Array(5).fill("豆乳"))
  })
})
