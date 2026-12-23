// @vitest-environment node
import "fake-indexeddb/auto"
import { and, eq } from "drizzle-orm"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createItem, updateItem } from "@/infrastructure/local/catalogRepository"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { MAX_FINISH_ROUNDS } from "@/infrastructure/sync/groupMigration"
import { approveRequest, requestRekey, withConfirmationNumbers } from "@/modules/e2ee/application/client/groupInvites"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { createGroupApps } from "@/test/groupApp"

/**
 * 鍵の渡し直しが、二重の承認・入れ替え・断り・外すことと重なっても、鍵と未送信の変更を失わないかを、
 * 端末のエンジンと本物のサーバーで壊しにいく（#300 の 2.7・2.8）
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))

const UNREADABLE = "（読めない値）"

describe.skipIf(!TEST_DB_URL)("鍵の渡し直しと切り替えの続き（実 DB）", () => {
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
    apps = createGroupApps((userId) => routers.createCaller({ userId, clientIp: "203.0.113.10" }))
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

  type App = Awaited<ReturnType<typeof apps.open>>

  /** 3 人のグループ。lostIndex の人は、包みも端末の写しもない（鍵を作り直した後と同じ） */
  async function lost(lostIndex = 2) {
    const { devices, groupId, key } = await groups.encrypted(3)
    for (const index of [1, 2]) if (index !== lostIndex) await groups.openApp(devices[index], key)
    const holders = [0, 1, 2].filter((index) => index !== lostIndex)
    const first = await apps.open(devices[holders[0]])
    await createItem(first.store, { name: "卵", quantity: 1, tagIds: [], groupId })
    await first.engine.sync()
    await db.delete(schema.e2eeGroupKeyWraps).where(eq(schema.e2eeGroupKeyWraps.userId, devices[lostIndex].userId))
    const second = await apps.open(devices[holders[1]])
    return { first, second, waiting: await apps.open(devices[lostIndex]), devices, groupId }
  }
  const holds = (app: App, groupId: string) => app.keyring.getView().currentKey(groupId) !== null
  const ask = (app: App, groupId: string) => requestRekey(app.keyring, app.caller.groupInvites, groupId)
  const requests = async (app: App, groupId: string) =>
    withConfirmationNumbers(await app.caller.groupInvites.listRequests({ groupId }))
  const approve = async (app: App, groupId: string) => {
    const [applied] = await requests(app, groupId)
    await approveRequest(app.keyring, app.caller.groupInvites, groupId, applied)
  }
  const versions = async (groupId: string) =>
    (await db.select().from(schema.e2eeGroupKeys).where(eq(schema.e2eeGroupKeys.groupId, groupId)))
      .map(({ version }) => version)
      .sort()

  it("2 人のメンバーが同じ渡し直しを同時に承認しても、当たるのは 1 つで、申し込んだ人は読み書きできる", async () => {
    const { first, second, waiting, groupId } = await lost()
    await ask(waiting, groupId)
    const [a] = await requests(first, groupId)
    const [b] = await requests(second, groupId)
    const results = await Promise.allSettled([
      approveRequest(first.keyring, first.caller.groupInvites, groupId, a),
      approveRequest(second.keyring, second.caller.groupInvites, groupId, b),
    ])
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1)
    await waiting.engine.sync()
    expect(await waiting.names(groupId)).toEqual(["卵"])
    await createItem(waiting.store, { name: "パン", quantity: 1, tagIds: [], groupId })
    await waiting.engine.sync()
    expect(await waiting.local.syncQueue.count()).toBe(0)
  })

  // Scenario: 渡し直しは鍵を持つメンバーならだれでも承認できる（申し込むのが鍵待ちのオーナー）
  it("鍵待ちのオーナーの申し込みをメンバーが承認すると読める。承認されるまでは読めない値のまま", async () => {
    const { first, waiting, groupId } = await lost(0)
    await ask(waiting, groupId)
    await waiting.engine.sync()
    expect(await waiting.names(groupId)).toEqual([UNREADABLE])
    await approve(first, groupId)
    await waiting.engine.sync()
    expect(await waiting.names(groupId)).toEqual(["卵"])
  })

  // Scenario: 渡し直しは断られてもすぐ申し込み直せる
  it("断られた後に申し込み直し、別のメンバーが承認すると読める", async () => {
    const { first, second, waiting, groupId, devices } = await lost()
    await ask(waiting, groupId)
    await first.caller.groupInvites.reject({ groupId, userId: devices[2].userId })
    await waiting.engine.sync()
    expect(holds(waiting, groupId)).toBe(false)
    await ask(waiting, groupId)
    await approve(second, groupId)
    await waiting.engine.sync()
    expect(await waiting.names(groupId)).toEqual(["卵"])
  })

  // Scenario: 鍵待ちのオーナーでもメンバーを外せる
  it("鍵待ちのオーナーがメンバーを外すと、鍵を持つ別のメンバーの次の同期で鍵が替わる", async () => {
    const { first: member, second: removed, waiting: owner, devices, groupId } = await lost(0)
    await owner.caller.identity.removeMember({ groupId, userId: devices[2].userId })
    await expect(removed.caller.groupKeys.getState({ groupId })).rejects.toThrow()
    await member.engine.sync()
    expect(await versions(groupId)).toEqual([1, 2])
    expect(await member.names(groupId)).toEqual(["卵"])
  })

  it("申し込みの後、承認の前に鍵が替わっても、同期した端末の承認で新しい鍵が届く", async () => {
    const { first: owner, waiting, devices, groupId } = await lost()
    await ask(waiting, groupId)
    await owner.caller.identity.removeMember({ groupId, userId: devices[1].userId })
    await owner.engine.sync()
    expect(await versions(groupId)).toEqual([1, 2])
    await approve(owner, groupId)
    await waiting.engine.sync()
    expect(holds(waiting, groupId)).toBe(true)
    expect(await waiting.names(groupId)).toEqual(["卵"])
  })

  it("承認の後、受け取る前に鍵が替わっても、新しい鍵と前の商品を読める", async () => {
    const { first: owner, waiting, devices, groupId } = await lost()
    await ask(waiting, groupId)
    await approve(owner, groupId)
    await owner.caller.identity.removeMember({ groupId, userId: devices[1].userId })
    await owner.engine.sync()
    expect(await versions(groupId)).toEqual([1, 2])
    await waiting.engine.sync()
    expect(holds(waiting, groupId)).toBe(true)
    expect(await waiting.names(groupId)).toEqual(["卵"])
    await createItem(waiting.store, { name: "パン", quantity: 1, tagIds: [], groupId })
    await waiting.engine.sync()
    await owner.engine.sync()
    expect((await owner.names(groupId)).sort()).toEqual(["パン", "卵"].sort())
  })

  it("未送信の名前の変更がある端末が、入れ替えから外れて鍵待ちになっても、行も変更も残り、受け取ると送る", async () => {
    const { devices, groupId, key } = await groups.encrypted(3)
    await groups.openApp(devices[2], key)
    const owner = await apps.open(devices[0])
    await createItem(owner.store, { name: "卵", quantity: 1, tagIds: [], groupId })
    await owner.engine.sync()
    const late = await apps.open(devices[2])
    const [item] = await late.local.items.toArray()
    await updateItem(late.store, { id: item.id, name: "有精卵" })
    await owner.caller.identity.removeMember({ groupId, userId: devices[1].userId })
    await owner.engine.sync()
    const rotated = (await db.select().from(schema.e2eeGroupKeys).where(eq(schema.e2eeGroupKeys.groupId, groupId))).find(
      ({ version }) => version === 2
    )!
    await db
      .delete(schema.e2eeGroupKeyWraps)
      .where(and(eq(schema.e2eeGroupKeyWraps.userId, devices[2].userId), eq(schema.e2eeGroupKeyWraps.keyId, rotated.id)))

    await late.engine.sync()
    expect(holds(late, groupId)).toBe(false)
    expect(await late.local.syncQueue.count()).toBe(1)
    expect(await late.names(groupId)).toEqual(["有精卵"])

    await ask(late, groupId)
    await approve(owner, groupId)
    await late.engine.sync()
    await late.engine.sync()
    expect(await late.local.syncQueue.count()).toBe(0)
    await owner.engine.sync()
    expect(await owner.names(groupId)).toEqual(["有精卵"])
  })

  it("暗号化し直しが 1 回の同期の上限に当たっても、行は残り、次の同期で切り替えを終える", async () => {
    const device = await groups.device()
    const groupId = await fixture.group(device.userId)
    const names = Array.from({ length: MAX_FINISH_ROUNDS + 5 }, (_, i) => `商品${i}`)
    await db.insert(schema.items).values(names.map((name) => ({ id: crypto.randomUUID(), name, userId: device.userId, groupId })))
    const caller = routers.createCaller({ userId: device.userId })
    // 1 回に 1 行だけ返す。呼び出しの回数の制限は、ここで確かめる対象ではないので戻す
    const reencrypt = vi.fn((input: Parameters<typeof caller.groupKeys.reencrypt>[0]) => {
      resetRateLimiters()
      return caller.groupKeys.reencrypt(input)
    })
    const app = await apps.open(device, {
      api: { pendingRows: (input) => caller.groupKeys.pendingRows({ ...input, limit: 1 }), reencrypt },
    })
    const groupRow = async () => (await db.select().from(schema.groups).where(eq(schema.groups.id, groupId)))[0]
    expect(reencrypt).toHaveBeenCalledTimes(MAX_FINISH_ROUNDS)
    expect((await groupRow()).migratedAt).toBeNull()
    expect((await app.names(groupId)).sort()).toEqual([...names].sort())

    resetRateLimiters()
    await app.engine.sync()
    expect((await groupRow()).migratedAt).not.toBeNull()
    expect((await app.names(groupId)).sort()).toEqual([...names].sort())
    const rows = await db.select().from(schema.items).where(eq(schema.items.groupId, groupId))
    expect(rows).toHaveLength(names.length)
    expect(rows.every(({ name }) => name.startsWith("e1.g"))).toBe(true)
  }, 120_000)
})
