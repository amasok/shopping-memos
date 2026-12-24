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
 * 切り替えと入れ替えを、途中で止める・応答を失う・別の端末が古いまま書く・グループが消える、で壊しにいく（#300 の 2.4）
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))

describe.skipIf(!TEST_DB_URL)("グループの切り替えと入れ替えへの攻撃（実 DB）", () => {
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
    vi.stubEnv("E2EE_GROUP_ENCRYPTION", "on")
    resetRateLimiters()
    logged = []
    for (const level of ["error", "warn", "log"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args))
    }
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await apps.closeAll()
  })
  afterAll(async () => {
    await fixture?.cleanup()
  })

  type App = Awaited<ReturnType<typeof apps.open>>

  const caller = (device: TestDevice) => routers.createCaller({ userId: device.userId })
  const groupRow = async (id: string) => (await db.select().from(schema.groups).where(eq(schema.groups.id, id)))[0]
  const itemRow = async (id: string) => (await db.select().from(schema.items).where(eq(schema.items.id, id)))[0]
  /** 端末の API（vi.fn で作ってある） */
  const apiOf = (app: App) => vi.mocked(app.api)

  /** サーバーのグループの行と名前に、平文が 1 つもない */
  async function expectAllSealed(groupId: string) {
    for (const table of [schema.items, schema.tags, schema.shoppingLists, schema.listItems]) {
      const rows = await db.select().from(table).where(eq(table.groupId, groupId))
      for (const { name } of rows) expect(name).toMatch(/^e1\.g/)
    }
    expect((await groupRow(groupId)).name).toMatch(/^e1\.g/)
  }

  const logText = () =>
    logged
      .flat()
      .map((value) => (value instanceof Error ? `${value.message} ${value.stack} ${String(value.cause)}` : JSON.stringify(value)))
      .join("\n")

  /** 2 人の平文のグループ。どちらの端末も、平文のころに 1 回同期している */
  async function twoApps() {
    const devices = [await groups.device(), await groups.device()]
    const groupId = await fixture.group(...devices.map(({ userId }) => userId))
    const ids = await fixture.rows(devices[0].userId, groupId, "卵")
    vi.stubEnv("E2EE_GROUP_ENCRYPTION", "off")
    const a = await apps.open(devices[0])
    const b = await apps.open(devices[1])
    vi.stubEnv("E2EE_GROUP_ENCRYPTION", "on")
    return { devices, groupId, ids, a, b }
  }

  /** 次の 1 回だけ、stage の呼び出しを失敗させる。processed なら、サーバーで処理した後に応答を失う */
  function breakOnce(app: App, device: TestDevice, stage: "start" | "pendingRows" | "reencrypt" | "complete", processed: boolean) {
    const real = caller(device).groupKeys[stage] as unknown as (input: unknown) => Promise<unknown>
    const spy = app.api[stage] as unknown as { mockImplementationOnce(work: (input: unknown) => Promise<never>): void }
    spy.mockImplementationOnce(async (input) => {
      if (processed) await real(input)
      throw new Error("Failed to fetch")
    })
  }

  const stages = ["start", "pendingRows", "reencrypt", "complete"] as const
  const cases = stages.flatMap((stage) => [
    [stage, "届かない", false] as const,
    [stage, "応答を失う", true] as const,
  ])

  it.each(cases)(
    "%s が%sまま A が閉じても、途中の A の未送信の変更は残り、B と A で切り替えが済む",
    async (stage, _, processed) => {
      const { devices, groupId, ids, a, b } = await twoApps()
      breakOnce(a, devices[0], stage, processed)
      a.recheck()
      await a.engine.sync()
      // 閉じている間に積んだ変更（まだ送っていない）
      await updateItem(a.store, { id: ids.item, name: "有精卵" })
      const bread = await createItem(a.store, { name: "食パン", quantity: 1, tagIds: [], groupId })
      b.recheck()
      await b.engine.sync()
      await a.engine.sync()
      await a.engine.sync()
      await b.engine.sync()

      expect((await groupRow(groupId)).migratedAt).not.toBeNull()
      await expectAllSealed(groupId)
      expect((await a.names(groupId)).sort()).toEqual(["有精卵", "食パン"].sort())
      expect((await b.names(groupId)).sort()).toEqual(["有精卵", "食パン"].sort())
      expect((await itemRow(bread.id)).name).toMatch(/^e1\.g/)
      expect(await a.local.syncQueue.count()).toBe(0)
      expect(logText()).not.toMatch(/卵|食パン|家族/)
    }
  )

  it("B が古いまま（平文のつもりで）書き換えた商品は、A の暗号化し直しに上書きされない", async () => {
    const { groupId, ids, a, b } = await twoApps()
    apiOf(b).pendingRows.mockRejectedValue(new Error("B は暗号化し直さない"))
    const real = a.caller.groupKeys.reencrypt
    apiOf(a).reencrypt.mockImplementationOnce(async (input) => {
      // A が行を読んだ後、書く前に、B が平文で書き換える
      await updateItem(b.store, { id: ids.item, name: "有精卵" })
      await b.engine.sync()
      expect((await itemRow(ids.item)).name).toBe("有精卵")
      return real(input as Parameters<typeof real>[0])
    })
    a.recheck()
    await a.engine.sync()
    await b.engine.sync()
    await a.engine.sync()

    await expectAllSealed(groupId)
    expect(await a.names(groupId)).toEqual(["有精卵"])
    expect(await b.names(groupId)).toEqual(["有精卵"])
  })

  it("完了の直前に、B が古いまま平文の商品を作っても、完了は断られ、その行も暗号化してから完了する", async () => {
    const { groupId, a, b } = await twoApps()
    apiOf(b).pendingRows.mockRejectedValue(new Error("B は暗号化し直さない"))
    const real = a.caller.groupKeys.complete
    apiOf(a).complete.mockImplementationOnce(async (input) => {
      const bread = await createItem(b.store, { name: "食パン", quantity: 1, tagIds: [], groupId })
      await b.engine.sync()
      expect((await itemRow(bread.id)).name).toBe("食パン")
      return real(input as Parameters<typeof real>[0])
    })
    a.recheck()
    await a.engine.sync()

    expect(a.api.complete).toHaveBeenCalledTimes(2)
    expect((await groupRow(groupId)).migratedAt).not.toBeNull()
    await expectAllSealed(groupId)
    // B が作った行は、A の pull の後にできたので、次の同期で届く
    await a.engine.sync()
    expect((await a.names(groupId)).sort()).toEqual(["卵", "食パン"].sort())
  })

  it("暗号化し直しの間にオーナーが名前を変えても、前の名前に戻らない", async () => {
    const { devices, groupId, a } = await twoApps()
    const real = a.caller.groupKeys.reencrypt
    apiOf(a).reencrypt.mockImplementationOnce(async (input) => {
      await caller(devices[0]).identity.updateGroup({ id: groupId, name: "実家" })
      return real(input as Parameters<typeof real>[0])
    })
    a.recheck()
    await a.engine.sync()
    await a.engine.sync()

    expect((await groupRow(groupId)).migratedAt).not.toBeNull()
    await expectAllSealed(groupId)
    expect(await a.groupNames()).toEqual(["実家"])
  })

  it("暗号化し直しの途中で鍵が閉じたら完了せず、開いた後の同期で、閉じる前後の変更を失わずに済む", async () => {
    const { groupId, ids, a } = await twoApps()
    const real = a.caller.groupKeys.reencrypt
    apiOf(a).reencrypt.mockImplementationOnce(async () => {
      await updateItem(a.store, { id: ids.item, name: "有精卵" })
      a.close()
      throw new Error("Failed to fetch")
    })
    a.recheck()
    await a.engine.sync()
    await a.engine.sync()
    expect((await groupRow(groupId)).migratedAt).toBeNull()
    expect(a.api.complete).not.toHaveBeenCalled()
    apiOf(a).reencrypt.mockImplementation((input) => real(input as Parameters<typeof real>[0]))

    a.reopen()
    await a.engine.sync()
    await a.engine.sync()
    expect((await groupRow(groupId)).migratedAt).not.toBeNull()
    await expectAllSealed(groupId)
    expect(await a.names(groupId)).toEqual(["有精卵"])
    expect(await a.local.syncQueue.count()).toBe(0)
  })

  it("暗号化し直しの途中で engine を止めたら、完了を送らずに終わる", async () => {
    const { groupId, a } = await twoApps()
    const real = a.caller.groupKeys.reencrypt
    let stopped: Promise<void> | undefined
    apiOf(a).reencrypt.mockImplementationOnce(async (input) => {
      stopped = a.engine.stop()
      return real(input as Parameters<typeof real>[0])
    })
    a.recheck()
    await a.engine.sync()
    await stopped
    expect(a.api.complete).not.toHaveBeenCalled()
    expect((await groupRow(groupId)).migratedAt).toBeNull()
  })

  it("始まった後にスイッチが off になっても、切り替えは最後まで進む", async () => {
    const { groupId, a, b } = await twoApps()
    apiOf(a).pendingRows.mockRejectedValueOnce(new Error("Failed to fetch"))
    a.recheck()
    await a.engine.sync()
    expect((await groupRow(groupId)).encryptionStartedAt).not.toBeNull()
    vi.stubEnv("E2EE_GROUP_ENCRYPTION", "off")
    await b.engine.sync()
    expect((await groupRow(groupId)).migratedAt).not.toBeNull()
    await expectAllSealed(groupId)
  })

  it("切り替えの途中でオーナーがグループを消しても、B の未送信の変更は黙って消えない", async () => {
    const { devices, groupId, ids, a, b } = await twoApps()
    apiOf(a).pendingRows.mockRejectedValue(new Error("Failed to fetch"))
    a.recheck()
    await a.engine.sync()
    apiOf(b).reencrypt.mockImplementationOnce(async () => {
      await updateItem(b.store, { id: ids.item, name: "有精卵" })
      await caller(devices[0]).identity.deleteGroup({ id: groupId })
      throw new Error("Failed to fetch")
    })
    await b.engine.sync()
    await a.engine.sync()
    await b.engine.sync()
    await b.engine.sync()

    // 行は作った A の個人の行になり、移行が開き直されて、開き直した端末で読める
    // （この道具の鍵の組は偽のサーバーなので、開いたままの端末には開き直しが伝わらない）
    expect(await itemRow(ids.item)).toMatchObject({ userId: devices[0].userId, groupId: null, name: "卵" })
    const [keySet] = await db.select().from(schema.e2eeKeySets).where(eq(schema.e2eeKeySets.userId, devices[0].userId))
    expect(keySet.migratedAt).toBeNull()
    const fresh = await apps.open(devices[0])
    expect(await fresh.names()).toEqual(["卵"])
    // B の変更は、もう書けないので、送れなかった変更として残る
    expect(await b.local.syncQueue.toArray()).toMatchObject([{ entityId: ids.item, status: "failed" }])
    const [failed] = await b.engine.listFailed({ version: 1, key: devices[1].dataKey })
    expect(failed.label).toContain("有精卵")
  })

  it("鍵の入れ替えの最中にグループが消えても、個人の行として読め、ログに名前を出さない", async () => {
    const { devices, groupId } = await groups.encrypted(2, (id, [by]) => fixture.rows(by.userId, id, "卵"))
    const a = await apps.open(devices[0])
    await caller(devices[0]).identity.removeMember({ groupId, userId: devices[1].userId })
    const real = a.caller.groupKeys.rotate
    apiOf(a).rotate.mockImplementationOnce(async (input) => {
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
