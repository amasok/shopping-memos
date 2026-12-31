// @vitest-environment node
import "fake-indexeddb/auto"
import { and, eq } from "drizzle-orm"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createItem } from "@/infrastructure/local/catalogRepository"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { generateIdentityKey, type GroupKey } from "@/modules/e2ee/domain/crypto"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { createGroupApps } from "@/test/groupApp"
import { openRow } from "@/test/openRow"

/**
 * 退出の後の鍵の入れ替えを、2 人の端末のエンジンと本物のサーバーで確かめる（#300 の 2.4）
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))

describe.skipIf(!TEST_DB_URL)("グループの鍵の入れ替え（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let routers: typeof import("@/infrastructure/trpc/routers").appRouter
  let fixture: ReturnType<typeof createE2eeFixture>
  let groups: ReturnType<typeof createEncryptedGroups>
  let apps: ReturnType<typeof createGroupApps>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    routers = (await import("@/infrastructure/trpc/routers")).appRouter
    fixture = createE2eeFixture(db)
    groups = createEncryptedGroups(db, fixture)
    apps = createGroupApps((userId) => routers.createCaller({ userId }))
  })
  beforeEach(() => {
    resetRateLimiters()
  })
  afterEach(async () => {
    await apps.closeAll()
  })
  afterAll(async () => {
    await fixture?.cleanup()
  })

  const groupRow = async (id: string) => (await db.select().from(schema.groups).where(eq(schema.groups.id, id)))[0]
  const itemRow = async (id: string) => (await db.select().from(schema.items).where(eq(schema.items.id, id)))[0]
  const keysOf = (groupId: string) => db.select().from(schema.e2eeGroupKeys).where(eq(schema.e2eeGroupKeys.groupId, groupId))
  const leave = (by: string, groupId: string, userId = by) =>
    routers.createCaller({ userId: by }).identity.removeMember({ groupId, userId })

  // Scenario: 抜けた後に書いた値は新しい鍵になる
  it("B を外した後に A が作った「パン」は版 2 の鍵の値で、残った C は前の商品も「パン」も読める", async () => {
    const { devices, groupId, key } = await groups.encrypted(3, (id, [by]) => fixture.rows(by.userId, id, "卵"))
    const [owner, removed, rest] = devices
    await groups.openApp(rest, key)
    const a = await apps.open(owner)
    const c = await apps.open(rest)
    await leave(owner.userId, groupId, removed.userId)
    const bread = await createItem(a.store, { name: "パン", quantity: 1, tagIds: [], groupId })
    await a.engine.sync()
    const current = (await keysOf(groupId)).find(({ version }) => version === 2)!
    const stored = (await itemRow(bread.id)).name
    expect(stored.startsWith(`e1.g${current.id}.`)).toBe(true)
    // 抜けた人の持つ版 1 の鍵では解けない
    await expect(openRow({ ...key, keyId: current.id } as GroupKey, "items", bread.id, stored)).rejects.toThrow()
    await c.engine.sync()
    expect((await c.names(groupId)).sort()).toEqual(["パン", "卵"].sort())
    expect(await a.local.syncQueue.count()).toBe(0)
  })

  // Scenario: 入れ替えが同時に起きても鍵は 1 つ
  it("B が抜けた後に A と C が同時に入れ替えても、版 2 の鍵は 1 つで、どちらも読み書きできる", async () => {
    const { devices, groupId, key } = await groups.encrypted(3)
    await groups.openApp(devices[1], key)
    await groups.openApp(devices[2], key)
    const [a, c] = [await apps.open(devices[0]), await apps.open(devices[2])]
    await leave(devices[1].userId, groupId)
    await Promise.all([a.engine.sync(), c.engine.sync()])
    await a.engine.sync()
    await c.engine.sync()
    expect((await keysOf(groupId)).filter(({ version }) => version === 2)).toHaveLength(1)
    expect(await keysOf(groupId)).toHaveLength(2)
    await createItem(a.store, { name: "パン", quantity: 1, tagIds: [], groupId })
    await createItem(c.store, { name: "米", quantity: 1, tagIds: [], groupId })
    await a.engine.sync()
    await c.engine.sync()
    await a.engine.sync()
    expect((await a.names(groupId)).sort()).toEqual(["パン", "米"].sort())
    expect((await c.names(groupId)).sort()).toEqual(["パン", "米"].sort())
  })

  // Scenario: すり替えられた公開鍵には鍵を渡さない
  it("公開鍵の替わったメンバーには包まずに鍵待ちにし、入れ替えは進む", async () => {
    const { devices, groupId } = await groups.encrypted(4)
    const [owner, swapped, removed, rest] = devices
    const a = await apps.open(owner)
    const other = await generateIdentityKey(swapped.dataKey, swapped.userId, 1)
    await db.update(schema.e2eeIdentityKeys).set({ publicKey: other.publicKey }).where(eq(schema.e2eeIdentityKeys.userId, swapped.userId))
    await leave(owner.userId, groupId, removed.userId)
    await a.engine.sync()
    const current = (await keysOf(groupId)).find(({ version }) => version === 2)!
    expect((await groupRow(groupId)).currentKeyId).toBe(current.id)
    const wraps = await db.select().from(schema.e2eeGroupKeyWraps).where(eq(schema.e2eeGroupKeyWraps.keyId, current.id))
    expect(wraps.map(({ userId }) => userId).sort()).toEqual([owner.userId, rest.userId].sort())
  })

  it("rotate の応答が届かなくても、次の同期で新しい鍵を受け取り、未送信の変更を送る", async () => {
    const { devices, groupId } = await groups.encrypted(2)
    const caller = routers.createCaller({ userId: devices[0].userId })
    const rotate = vi.fn(async (input: Parameters<typeof caller.groupKeys.rotate>[0]) => {
      await caller.groupKeys.rotate(input)
      throw new Error("no response")
    })
    const a = await apps.open(devices[0], { api: { rotate } })
    await leave(devices[0].userId, groupId, devices[1].userId)
    const bread = await createItem(a.store, { name: "パン", quantity: 1, tagIds: [], groupId })
    await a.engine.sync()
    await a.engine.sync()
    expect(rotate).toHaveBeenCalledTimes(1)
    expect(await a.local.syncQueue.count()).toBe(0)
    const [row] = await db.select().from(schema.items).where(and(eq(schema.items.id, bread.id), eq(schema.items.groupId, groupId)))
    const current = (await keysOf(groupId)).find(({ version }) => version === 2)!
    expect(row.name.startsWith(`e1.g${current.id}.`)).toBe(true)
  })
})
