// @vitest-environment node
import "fake-indexeddb/auto"
import { and, eq } from "drizzle-orm"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createItem, updateItem } from "@/infrastructure/local/catalogRepository"
import { addNewItemToList, createList } from "@/infrastructure/local/shoppingRepository"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { generateIdentityKey, type GroupKey } from "@/modules/e2ee/domain/crypto"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { createGroupApps } from "@/test/groupApp"
import { openRow } from "@/test/openRow"

/**
 * 今あるグループの切り替えと、退出の後の鍵の入れ替えを、2 人の端末のエンジンと本物のサーバーで確かめる（#300 の 2.4）
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))

describe.skipIf(!TEST_DB_URL)("グループの切り替えと鍵の入れ替え（実 DB）", () => {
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
    vi.stubEnv("E2EE_GROUP_ENCRYPTION", "on")
    resetRateLimiters()
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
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

  /** 準備のそろった平文のグループ（商品・タグ・リスト・リストの商品が 1 件ずつ） */
  async function plainGroup(count: number) {
    const devices = await Promise.all(Array.from({ length: count }, () => groups.device()))
    const groupId = await fixture.group(...devices.map(({ userId }) => userId))
    const ids = await fixture.rows(devices[0].userId, groupId, "卵")
    return { devices, groupId, ids }
  }

  it("全員の準備がそろったグループは、同期の最後に切り替わり、名前は変わらない", async () => {
    const { devices, groupId, ids } = await plainGroup(2)
    // B は平文のころに同期している（版 1 の鍵を受け取れる）
    vi.stubEnv("E2EE_GROUP_ENCRYPTION", "off")
    const b = await apps.open(devices[1])
    vi.stubEnv("E2EE_GROUP_ENCRYPTION", "on")
    const a = await apps.open(devices[0])
    expect((await groupRow(groupId)).migratedAt).not.toBeNull()
    expect((await groupRow(groupId)).name).toMatch(/^e1\.g/)
    expect((await itemRow(ids.item)).name).toMatch(/^e1\.g/)
    expect(await a.names(groupId)).toEqual(["卵"])
    expect(await a.groupNames()).toEqual(["家族"])
    await b.engine.sync()
    expect(await b.names(groupId)).toEqual(["卵"])
    expect(await b.groupNames()).toEqual(["家族"])
  })

  it("切り替えの後、端末の DB の行に平文が残らない", async () => {
    const { devices, groupId } = await plainGroup(1)
    const a = await apps.open(devices[0])
    for (const table of [a.local.items, a.local.tags, a.local.lists, a.local.listItems]) {
      const rows = (await table.toArray()) as { name: string; groupId?: string }[]
      expect(rows.length).toBeGreaterThan(0)
      expect(rows.every(({ name }) => name.startsWith("e1.g"))).toBe(true)
    }
    expect(await a.names(groupId)).toEqual(["卵"])
  })

  // Scenario: 途中で閉じても別のメンバーの端末で続く
  it("A が切り替えの途中で閉じても、B の端末が残りの行を暗号化し、名前は変わらない", async () => {
    const { devices, groupId, ids } = await plainGroup(2)
    // B は平文のころに同期している（版 1 の鍵を受け取れる）
    vi.stubEnv("E2EE_GROUP_ENCRYPTION", "off")
    const b = await apps.open(devices[1])
    vi.stubEnv("E2EE_GROUP_ENCRYPTION", "on")
    const a = await apps.open(devices[0], { api: { reencrypt: async () => { throw new Error("closed") } } })
    expect(await groupRow(groupId)).toMatchObject({ migratedAt: null, name: "家族" })
    expect((await groupRow(groupId)).encryptionStartedAt).not.toBeNull()
    await a.engine.stop()
    await b.engine.sync()
    expect((await groupRow(groupId)).migratedAt).not.toBeNull()
    expect((await itemRow(ids.item)).name).toMatch(/^e1\.g/)
    expect(await b.names(groupId)).toEqual(["卵"])
    expect(await b.groupNames()).toEqual(["家族"])
  })

  it("start の応答が届かなくても、次の同期で自分の鍵を受け取って続ける", async () => {
    const { devices, groupId } = await plainGroup(1)
    const caller = routers.createCaller({ userId: devices[0].userId })
    const start = vi.fn(async (input: Parameters<typeof caller.groupKeys.start>[0]) => {
      await caller.groupKeys.start(input)
      throw new Error("no response")
    })
    const a = await apps.open(devices[0], { api: { start } })
    await a.engine.sync()
    expect(start).toHaveBeenCalledTimes(1)
    expect((await groupRow(groupId)).migratedAt).not.toBeNull()
    expect(await a.names(groupId)).toEqual(["卵"])
  })

  // Scenario: 2 台が同時に始めても鍵は 1 つ
  it("2 人の端末が同時に始めても、鍵は 1 つで、どちらも読み書きできる", async () => {
    const { devices, groupId } = await plainGroup(2)
    vi.stubEnv("E2EE_GROUP_ENCRYPTION", "off")
    const [a, b] = [await apps.open(devices[0]), await apps.open(devices[1])]
    vi.stubEnv("E2EE_GROUP_ENCRYPTION", "on")
    a.recheck()
    b.recheck()
    await Promise.all([a.engine.sync(), b.engine.sync()])
    await a.engine.sync()
    await b.engine.sync()
    expect(await keysOf(groupId)).toHaveLength(1)
    expect((await groupRow(groupId)).migratedAt).not.toBeNull()
    await createItem(a.store, { name: "パン", quantity: 1, tagIds: [], groupId })
    await a.engine.sync()
    await b.engine.sync()
    expect((await b.names(groupId)).sort()).toEqual(["パン", "卵"].sort())
    expect(await b.local.syncQueue.count()).toBe(0)
  })

  it("pull の後にほかの端末が切り替えを終えても、その同期の終わりには、グループの名前が読める", async () => {
    const { devices, groupId } = await plainGroup(2)
    vi.stubEnv("E2EE_GROUP_ENCRYPTION", "off")
    const [a, b] = [await apps.open(devices[0]), await apps.open(devices[1])]
    vi.stubEnv("E2EE_GROUP_ENCRYPTION", "on")
    a.recheck()
    b.recheck()
    // B が始める直前に、A が切り替えを終える
    const { groupKeys } = routers.createCaller({ userId: devices[1].userId })
    vi.mocked(b.api.start).mockImplementation(async (input) => {
      await a.engine.sync()
      return groupKeys.start(input)
    })
    await b.engine.sync()
    expect(b.api.start).toHaveBeenCalledTimes(1)
    expect((await groupRow(groupId)).migratedAt).not.toBeNull()
    expect(await b.groupNames()).toEqual(["家族"])
  })

  it("切り替えの直後にグループの一覧を取れなければ、その同期の中でもう一度取る", async () => {
    const { devices } = await plainGroup(1)
    vi.stubEnv("E2EE_GROUP_ENCRYPTION", "off")
    const a = await apps.open(devices[0])
    vi.stubEnv("E2EE_GROUP_ENCRYPTION", "on")
    a.recheck()
    const { identity } = routers.createCaller({ userId: devices[0].userId })
    vi.spyOn(console, "warn").mockImplementation(() => {})
    a.getGroups.mockImplementationOnce(() => identity.getGroups()).mockRejectedValueOnce(new Error("network"))
    await a.engine.sync()
    expect(await a.groupNames()).toEqual(["家族"])
  })

  // Scenario: スイッチが off なら切り替わらない
  it("スイッチが off なら平文のままで、同期のたびに状態を尋ねない", async () => {
    vi.stubEnv("E2EE_GROUP_ENCRYPTION", "off")
    const { devices, groupId, ids } = await plainGroup(1)
    await fixture.group(devices[0].userId)
    const a = await apps.open(devices[0])
    await a.engine.sync()
    await a.engine.sync()
    expect(await groupRow(groupId)).toMatchObject({ encryptionStartedAt: null, name: "家族" })
    expect((await itemRow(ids.item)).name).toBe("卵")
    expect(a.api.getState).toHaveBeenCalledTimes(1)
    const item = await createItem(a.store, { name: "パン", quantity: 1, tagIds: [], groupId })
    await a.engine.sync()
    expect((await itemRow(item.id)).name).toBe("パン")
  })

  // Scenario: 全員の準備がそろうまで切り替わらない
  it("3 人のうち 1 人の準備がまだなら、平文のまま使える", async () => {
    const devices = [await groups.device(), await groups.device(), await groups.device("ready")]
    const groupId = await fixture.group(...devices.map(({ userId }) => userId))
    const a = await apps.open(devices[0])
    const item = await createItem(a.store, { name: "パン", quantity: 1, tagIds: [], groupId })
    await a.engine.sync()
    expect((await groupRow(groupId)).encryptionStartedAt).toBeNull()
    expect((await itemRow(item.id)).name).toBe("パン")
    expect(a.api.start).not.toHaveBeenCalled()
  })

  it("切り替えの間に積んだ平文の変更と、送れなかった変更の平文も e1.g になる", async () => {
    const { devices, groupId, ids } = await plainGroup(1)
    vi.stubEnv("E2EE_GROUP_ENCRYPTION", "off")
    const a = await apps.open(devices[0])
    const list = await createList(a.store, { name: "週末", groupId })
    const bread = await addNewItemToList(a.store, { listId: list.id, name: "パン", quantity: 1 })
    await updateItem(a.store, { id: ids.item, name: "有精卵" })
    const [op] = await a.local.syncQueue.where("entityId").equals(ids.item).toArray()
    await a.local.syncQueue.update(op.id, { status: "failed", lastError: "forbidden" })
    vi.stubEnv("E2EE_GROUP_ENCRYPTION", "on")
    a.recheck()
    await a.engine.sync()
    expect(await a.local.syncQueue.toArray()).toMatchObject([
      { id: op.id, status: "failed", patch: { name: expect.stringMatching(/^e1\.g/) } },
    ])
    const [row] = await db.select().from(schema.listItems).where(eq(schema.listItems.id, bread.id))
    expect(row.name).toMatch(/^e1\.g/)
    const failed = await a.engine.listFailed({ version: 1, key: devices[0].dataKey })
    expect(failed[0].label).toBe("有精卵 を変更")
  })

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

  it("切り替えの途中でメンバーが抜けたら、入れ替えてから新しい鍵で続ける", async () => {
    const { devices, groupId } = await plainGroup(2)
    const a = await apps.open(devices[0], { api: { complete: async () => { throw new Error("closed") } } })
    await a.engine.stop()
    await leave(devices[1].userId, groupId)
    const again = await apps.open(devices[0])
    await again.engine.sync()
    expect((await groupRow(groupId)).migratedAt).not.toBeNull()
    expect((await keysOf(groupId)).map(({ version }) => version).sort()).toEqual([1, 2])
    expect(await again.names(groupId)).toEqual(["卵"])
  })
})
