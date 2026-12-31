// @vitest-environment node
import "fake-indexeddb/auto"
import { eq } from "drizzle-orm"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createItem, updateItem } from "@/infrastructure/local/catalogRepository"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { createGroupApps } from "@/test/groupApp"
import type { TestDevice } from "@/test/groupKeyDevice"

/**
 * 鍵の入れ替えと未送信の変更を、グループが消える・鍵が閉じる、で壊しにいく（#300 の 2.4）
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))

describe.skipIf(!TEST_DB_URL)("グループの鍵の入れ替えへの攻撃（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let routers: typeof import("@/infrastructure/trpc/routers").appRouter
  let fixture: ReturnType<typeof createE2eeFixture>
  let groups: ReturnType<typeof createEncryptedGroups>
  let apps: ReturnType<typeof createGroupApps>
  let logged: unknown[][] = []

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
    logged = []
    for (const level of ["error", "warn", "log"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args))
    }
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await apps.closeAll()
  })
  afterAll(async () => {
    await fixture?.cleanup()
  })

  const caller = (device: TestDevice) => routers.createCaller({ userId: device.userId })
  const groupRow = async (id: string) => (await db.select().from(schema.groups).where(eq(schema.groups.id, id)))[0]
  const itemRow = async (id: string) => (await db.select().from(schema.items).where(eq(schema.items.id, id)))[0]

  const logText = () =>
    logged
      .flat()
      .map((value) => (value instanceof Error ? `${value.message} ${value.stack} ${String(value.cause)}` : JSON.stringify(value)))
      .join("\n")

  it("オーナーがグループを消しても、B の未送信の変更は黙って消えない", async () => {
    let egg = ""
    const { devices, groupId, key } = await groups.encrypted(2, async (id, [by]) => {
      egg = (await fixture.rows(by.userId, id, "卵")).item
    })
    await groups.openApp(devices[1], key)
    const [a, b] = [await apps.open(devices[0]), await apps.open(devices[1])]
    expect(await b.names(groupId)).toEqual(["卵"])
    await updateItem(b.store, { id: egg, name: "有精卵" })
    await caller(devices[0]).identity.deleteGroup({ id: groupId })
    await b.engine.sync()
    await a.engine.sync()
    await b.engine.sync()
    await b.engine.sync()

    // 行は作った A の個人の行になり、前の名前のまま読める
    expect(await itemRow(egg)).toMatchObject({ userId: devices[0].userId, groupId: null })
    expect(await a.names()).toEqual(["卵"])
    // B の変更は、もう書けないので、送れなかった変更として残る
    expect(await b.local.syncQueue.toArray()).toMatchObject([{ entityId: egg, status: "failed" }])
    const [failed] = await b.engine.listFailed({ version: 1, key: devices[1].dataKey })
    expect(failed.label).toContain("有精卵")
    expect(logText()).not.toContain("卵")
  })

  it("鍵の入れ替えの最中にグループが消えても、個人の行として読め、ログに名前を出さない", async () => {
    const { devices, groupId } = await groups.encrypted(2, (id, [by]) => fixture.rows(by.userId, id, "卵"))
    const a = await apps.open(devices[0])
    await caller(devices[0]).identity.removeMember({ groupId, userId: devices[1].userId })
    const real = a.caller.groupKeys.rotate
    vi.mocked(a.api.rotate).mockImplementationOnce(async (input) => {
      await caller(devices[0]).identity.deleteGroup({ id: groupId })
      return real(input as Parameters<typeof real>[0])
    })
    await a.engine.sync()
    await a.engine.sync()
    expect(a.api.rotate).toHaveBeenCalledTimes(1)
    expect(await a.names()).toEqual(["卵"])
    expect(logText()).not.toContain("卵")
  })

  it("鍵が閉じた端末は入れ替えず、積んだ変更を残し、開いた後に新しい鍵で送る", async () => {
    const { devices, groupId } = await groups.encrypted(2)
    const a = await apps.open(devices[0])
    await caller(devices[0]).identity.removeMember({ groupId, userId: devices[1].userId })
    const bread = await createItem(a.store, { name: "食パン", quantity: 1, tagIds: [], groupId })
    a.close()
    await a.engine.sync()
    expect(a.api.rotate).not.toHaveBeenCalled()
    expect(await a.local.syncQueue.count()).toBe(1)
    a.reopen()
    await a.engine.sync()
    await a.engine.sync()
    expect((await groupRow(groupId)).rotationNeededAt).toBeNull()
    const stored = (await itemRow(bread.id)).name
    expect(stored.startsWith(`e1.g${(await groupRow(groupId)).currentKeyId}.`)).toBe(true)
    expect(await a.local.syncQueue.count()).toBe(0)
  })
})
