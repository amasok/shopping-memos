// @vitest-environment node
import "fake-indexeddb/auto"
import { eq } from "drizzle-orm"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createItem, createTag, updateItem } from "@/infrastructure/local/catalogRepository"
import { sealGroupName } from "@/infrastructure/local/rowCipher"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { createNewGroup } from "@/modules/e2ee/application/client/newGroup"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { createGroupApps } from "@/test/groupApp"
import type { TestDevice } from "@/test/groupKeyDevice"

/**
 * グループの作成・名前の変更・削除を、端末のエンジンと本物のサーバーで確かめる（#300 の 2.5）
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))

describe.skipIf(!TEST_DB_URL)("暗号化したグループの作成・名前の変更・削除（実 DB）", () => {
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

  const itemRow = async (id: string) => (await db.select().from(schema.items).where(eq(schema.items.id, id)))[0]
  const newGroup = async (device: TestDevice, app: Awaited<ReturnType<typeof apps.open>>) => {
    const identity = (await app.keyring.openOwnIdentity())!
    return createNewGroup(device.userId, { version: 1, key: device.dataKey }, identity, "家族")
  }

  it("最初から暗号化したグループを作り、すぐに名前が読めて、商品を暗号化して送れる", async () => {
    const device = await groups.device()
    const a = await apps.open(device)
    const input = await newGroup(device, a)
    const { groupId } = input.encryption
    await a.caller.identity.createGroup(input)
    // 応答が届かなかったときの送り直し
    await a.caller.identity.createGroup(input)
    await a.keyring.refresh([groupId])
    await a.engine.sync()
    expect(await a.groupNames()).toEqual(["家族"])
    const [row] = await db.select().from(schema.groups).where(eq(schema.groups.id, groupId))
    expect(row.name).toBe(input.name)
    expect(row.migratedAt).not.toBeNull()
    const item = await createItem(a.store, { name: "米", quantity: 1, tagIds: [], groupId })
    await a.engine.sync()
    expect((await itemRow(item.id)).name.startsWith(`e1.g${input.encryption.keyId}.`)).toBe(true)
    // 新しい端末でも読める
    const second = await apps.open(device)
    expect(await second.groupNames()).toEqual(["家族"])
    expect(await second.names(groupId)).toEqual(["米"])
  })

  it("作った後の鍵の受け取りに失敗しても、次の同期で読める", async () => {
    const device = await groups.device()
    const a = await apps.open(device)
    await a.caller.identity.createGroup(await newGroup(device, a))
    await a.engine.sync()
    expect(await a.groupNames()).toEqual(["家族"])
  })

  it("鍵の入れ替えを知らない端末の名前は断られ、同期してから包み直すと通る", async () => {
    const { devices, groupId, key } = await groups.encrypted(3)
    const [owner, rest, removed] = devices
    await groups.openApp(rest, key)
    const [a, c] = [await apps.open(owner), await apps.open(rest)]
    await routers.createCaller({ userId: removed.userId }).identity.removeMember({ groupId, userId: removed.userId })
    await c.engine.sync()
    const rename = async () =>
      a.caller.identity.updateGroup({ id: groupId, name: await sealGroupName(a.keyring.getView(), groupId, "実家") })
    await expect(rename()).rejects.toMatchObject({ code: "CONFLICT" })
    await a.engine.sync()
    await rename()
    await a.engine.sync()
    await c.engine.sync()
    expect(await a.groupNames()).toEqual(["実家"])
    expect(await c.groupNames()).toEqual(["実家"])
  })

  /** B が「米」を作った、2 人のグループをオーナーが消す */
  async function deletedGroup() {
    const { devices, groupId, key } = await groups.encrypted(2)
    const [owner, maker] = devices
    await groups.openApp(maker, key)
    const b = await apps.open(maker)
    const rice = await createItem(b.store, { name: "米", quantity: 1, tagIds: [], groupId })
    await b.engine.sync()
    await routers.createCaller({ userId: owner.userId }).identity.deleteGroup({ id: groupId })
    return { owner, maker, b, rice }
  }

  // Scenario: グループを消しても作った人は読める
  it("A がグループを消しても、B の個人の商品に「米」が出て、「玄米」に変えると e1.p になる", async () => {
    const { b, rice } = await deletedGroup()
    await b.engine.sync()
    expect(await b.names()).toEqual(["米"])
    expect((await itemRow(rice.id)).name).toMatch(/^e1\.g/)
    await updateItem(b.store, { id: rice.id, name: "玄米" })
    await b.engine.sync()
    expect((await itemRow(rice.id)).name).toMatch(/^e1\.p/)
    expect(await b.names()).toEqual(["玄米"])
    expect(await b.local.syncQueue.count()).toBe(0)
  })

  it("消えたグループの、ほかの人のタグとの結び付きは端末にも残らず、残ったタグのまま編集できる（#330）", async () => {
    const { devices, groupId, key } = await groups.encrypted(2)
    const [owner, maker] = devices
    await groups.openApp(maker, key)
    const a = await apps.open(owner)
    const ofOwner = await createTag(a.store, { name: "食品", groupId })
    await a.engine.sync()
    const b = await apps.open(maker)
    const own = await createTag(b.store, { name: "米類", groupId })
    const rice = await createItem(b.store, { name: "米", quantity: 1, tagIds: [ofOwner.id, own.id], groupId })
    await b.engine.sync()
    expect((await b.local.items.get(rice.id))?.tagIds).toHaveLength(2)

    await a.caller.identity.deleteGroup({ id: groupId })
    await b.engine.sync()

    const item = await b.local.items.get(rice.id)
    expect(item?.tagIds).toEqual([own.id])
    // 編集の画面は、今のタグも一緒に送る
    await updateItem(b.store, { id: rice.id, name: "玄米", tagIds: item!.tagIds })
    await b.engine.sync()
    expect(await b.local.syncQueue.count()).toBe(0)
    expect(await b.names()).toEqual(["玄米"])
  })

  // Scenario: 消えたグループの行は新しい端末でも読める
  it("グループを消した後に、作った人が新しい端末で開いても、商品の名前が出る", async () => {
    const { maker } = await deletedGroup()
    const fresh = await apps.open(maker)
    await fresh.engine.sync()
    expect(await fresh.names()).toEqual(["米"])
  })
})
