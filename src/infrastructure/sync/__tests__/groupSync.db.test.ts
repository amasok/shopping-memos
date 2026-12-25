// @vitest-environment node
import "fake-indexeddb/auto"
import { eq } from "drizzle-orm"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { queryItems } from "@/hooks/data/catalogQueries"
import { createItem, updateItem } from "@/infrastructure/local/catalogRepository"
import { createClock } from "@/infrastructure/local/clock"
import type { LocalStore } from "@/infrastructure/local/repository"
import { addNewItemToList, createList } from "@/infrastructure/local/shoppingRepository"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { ShoppingMemosDB } from "@/lib/db"
import { createFakeKeys, createFakeServer } from "@/modules/e2ee/application/client/__tests__/fakeE2eeServer"
import { createE2eeSession } from "@/modules/e2ee/application/client/e2eeSession"
import { createGroupKeyring } from "@/modules/e2ee/application/client/groupKeyring"
import { generateGroupKey, type GroupKey } from "@/modules/e2ee/domain/crypto"
import { createGroupKeyStore } from "@/modules/e2ee/infrastructure/groupKeyStore"
import type { SyncPullInput, SyncPushInput } from "@/shared/schemas/sync"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { rotation, startInput, type TestDevice } from "@/test/groupKeyDevice"
import { openRow } from "@/test/openRow"
import { asClient } from "@/test/trpcErrors"
import { SyncEngine } from "../SyncEngine"

/**
 * 2 人の端末のエンジンと本物のサーバーを、実 DB でつないで確かめる（#300 の段階 2）
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))

describe.skipIf(!TEST_DB_URL)("暗号化したグループの同期（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let routers: typeof import("@/infrastructure/trpc/routers").appRouter
  let fixture: ReturnType<typeof createE2eeFixture>
  let groups: ReturnType<typeof createEncryptedGroups>
  const opened: Array<{ engine: SyncEngine; local: ShoppingMemosDB }> = []

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    routers = (await import("@/infrastructure/trpc/routers")).appRouter
    fixture = createE2eeFixture(db)
    groups = createEncryptedGroups(db, fixture)
  })
  beforeEach(() => {
    vi.stubEnv("E2EE_GROUP_ENCRYPTION", "on")
    resetRateLimiters()
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    for (const { engine, local } of opened.splice(0)) {
      await engine.stop()
      await local.delete()
    }
  })
  afterAll(async () => {
    await fixture?.cleanup()
  })

  /** アプリを開いた端末 */
  async function openApp(device: TestDevice) {
    const local = new ShoppingMemosDB(`group-sync-${crypto.randomUUID()}`)
    const caller = asClient(routers.createCaller({ userId: device.userId }))
    const fake = await createFakeKeys()
    fake.state.key = { version: 1, key: device.dataKey }
    fake.state.started = true
    const session = createE2eeSession({ userId: device.userId, api: createFakeServer().api, keys: fake.keys })
    await session.load()
    const { getState, listMyWraps, saveSelfWrap } = caller.groupKeys
    const keyring = createGroupKeyring({
      userId: device.userId,
      api: { getState, listMyWraps, saveSelfWrap, listReceivedInvites: () => caller.groupInvites.listReceived() },
      keys: fake.keys,
      store: createGroupKeyStore(async () => local),
    })
    const push = vi.fn((input: SyncPushInput) => caller.sync.push(input))
    const engine = new SyncEngine({
      db: local,
      transport: { push, pull: (input: SyncPullInput) => caller.sync.pull(input) },
      e2ee: session, groupKeys: keyring, lockName: `group-sync-${device.userId}`, locks: null,
      setTimer: () => 0, clearTimer: () => {},
    })
    opened.push({ engine, local })
    const store: LocalStore = {
      db: local, clock: createClock(0), queue: true,
      sealingKey: session.sealingKey, openKey: session.currentKey, groupKeys: keyring.getView,
    }
    const names = async (groupId: string) => (await queryItems(store, { groupId })).map(({ name }) => name)
    await engine.sync()
    const key = fake.state.key
    const close = () => void (fake.state.key = null)
    const open = () => void (fake.state.key = key)
    return { local, engine, store, names, push, close, open }
  }
  /** by の端末が、鍵を次の版に入れ替える */
  async function rotate(by: TestDevice, key: GroupKey, others: TestDevice[], excluded: string[] = []) {
    const { next, input } = await rotation(key, by, others, excluded)
    await routers.createCaller({ userId: by.userId }).groupKeys.rotate(input)
    return next
  }
  /** サーバーの値を、その鍵で解く */
  const openServerName = async (key: GroupKey, id: string) => openRow(key, "items", id, (await serverName(id))!)
  const serverName = async (id: string) =>
    (await db.select({ name: schema.items.name }).from(schema.items).where(eq(schema.items.id, id)))[0]?.name

  // Scenario: グループの商品は e1.g の形で送られ、メンバーの画面には名前が出る
  it("A が足した「卵」は、サーバーでは e1.g の形で、B の画面には「卵」と出る", async () => {
    const devices = [await groups.device(), await groups.device()]
    const groupId = await fixture.group(devices[0].userId, devices[1].userId)
    // B は平文のころに同期しているので、届いた版 1 の鍵を信じてよい（design.md の D6）
    const b = await openApp(devices[1])
    const key = generateGroupKey(groupId, 1)
    await groups.keys.start(devices[0].userId, await startInput(key, devices[0], [devices[1]]))
    await groups.finish(devices[0], key)
    const a = await openApp(devices[0])
    const item = await createItem(a.store, { name: "卵", quantity: 1, tagIds: [], groupId })
    await a.engine.sync()
    expect(await a.local.syncQueue.count()).toBe(0)
    const stored = await serverName(item.id)
    expect(stored?.startsWith(`e1.g${key.keyId}.`)).toBe(true)
    expect(stored).not.toContain("卵")
    await b.engine.sync()
    expect(await b.names(groupId)).toEqual(["卵"])
  })

  // Scenario: オフラインで積んだ変更は新しい鍵で送り直される
  it("オフラインで作った「卵」は、その間に入れ替わった版 2 の鍵の値で保存される", async () => {
    const { devices, groupId, key } = await groups.encrypted(2)
    const a = await openApp(devices[0])
    const item = await createItem(a.store, { name: "卵", quantity: 1, tagIds: [], groupId })
    const next = await rotate(devices[1], key, [devices[0]])
    await a.engine.sync()
    expect(await openServerName(next, item.id)).toBe("卵")
    expect(await a.local.syncQueue.count()).toBe(0)
  })

  it("オフラインで作ったリストとその商品も、入れ替わった鍵で順に保存される", async () => {
    const { devices, groupId, key } = await groups.encrypted(2)
    const a = await openApp(devices[0])
    const list = await createList(a.store, { name: "週末", groupId })
    const bread = await addNewItemToList(a.store, { listId: list.id, name: "パン", quantity: 1 })
    const next = await rotate(devices[1], key, [devices[0]])
    await a.engine.sync()
    expect(await a.local.syncQueue.toArray()).toEqual([])
    const [row] = await db.select().from(schema.listItems).where(eq(schema.listItems.listId, list.id))
    expect(await openRow(next, "list_items", row.id, row.name)).toBe("パン")
    expect(row.id).toBe(bread.id)
  })

  // Scenario: 鍵の入れ替えの間に変えた名前は失われない
  it("鍵が閉じたまま同期しても「有精卵」は残り、鍵を開くと版 2 の鍵の値で保存される", async () => {
    const { devices, groupId, key } = await groups.encrypted(2)
    const a = await openApp(devices[0])
    const item = await createItem(a.store, { name: "卵", quantity: 1, tagIds: [], groupId })
    await a.engine.sync()
    await updateItem(a.store, { id: item.id, name: "有精卵" })
    a.close()
    const next = await rotate(devices[1], key, [devices[0]])
    await a.engine.sync()
    expect(a.engine.getState()).toMatchObject({ pendingCount: 1, failedCount: 0 })
    a.open()
    await a.engine.sync()
    expect(await openServerName(next, item.id)).toBe("有精卵")
    expect(await a.names(groupId)).toEqual(["有精卵"])
    expect(await a.local.syncQueue.count()).toBe(0)
  })

  // Scenario: 切り替えの前に積んだ平文の変更は失われない
  it("平文のまま積んだ「有精卵」は、切り替え済みになった後、今の鍵の値で保存される", async () => {
    const [owner, member] = [await groups.device(), await groups.device()]
    const groupId = await fixture.group(owner.userId, member.userId)
    const a = await openApp(member)
    const item = await createItem(a.store, { name: "卵", quantity: 1, tagIds: [], groupId })
    await a.engine.sync()
    expect(await serverName(item.id)).toBe("卵")
    await updateItem(a.store, { id: item.id, name: "有精卵" })
    const key = generateGroupKey(groupId, 1)
    await groups.keys.start(owner.userId, await startInput(key, owner, [member]))
    await groups.finish(owner, key)
    await a.engine.sync()
    expect(await openServerName(key, item.id)).toBe("有精卵")
    expect(await a.local.syncQueue.count()).toBe(0)
  })

  // Scenario: 鍵待ちのグループの変更は、個人の同期を止めない
  it("鍵待ちのグループの変更の後に作った個人の「米」は保存され、グループの変更は未送信のまま残る", async () => {
    const { devices, groupId, key } = await groups.encrypted(2)
    const a = await openApp(devices[0])
    const egg = await createItem(a.store, { name: "卵", quantity: 1, tagIds: [], groupId })
    await rotate(devices[1], key, [], [devices[0].userId])
    const rice = await createItem(a.store, { name: "米", quantity: 1, tagIds: [] })
    await a.engine.sync()
    expect(await openRow({ version: 1, key: devices[0].dataKey }, "items", rice.id, (await serverName(rice.id))!)).toBe("米")
    expect(await serverName(egg.id)).toBeUndefined()
    expect(await a.local.syncQueue.toArray()).toMatchObject([{ entityId: egg.id, status: "waitingForKey" }])
    expect(a.engine.getState()).toMatchObject({ pendingCount: 1, failedCount: 0 })
  })
})
