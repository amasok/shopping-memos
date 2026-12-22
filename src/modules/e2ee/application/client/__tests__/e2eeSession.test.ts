// @vitest-environment node
import { beforeEach, describe, expect, it } from "vitest"
import { E2EE_MIGRATION_BATCH } from "@/shared/schemas/e2ee"
import { createE2eeSession, KeyClosedError, MigrationStalledError } from "../e2eeSession"
import { openRecord } from "../recordCipher"
import { createFakeKeys, createFakeServer, type ServerRow } from "./fakeE2eeServer"

const USER = "11111111-1111-4111-8111-111111111111"
const row = (id: string, name: string, extra: Partial<ServerRow> = {}): ServerRow => ({
  table: "items",
  id,
  updatedAt: "t0",
  values: { name },
  ...extra,
})

let device: Awaited<ReturnType<typeof createFakeKeys>>
beforeEach(async () => {
  device = await createFakeKeys()
})
const sessionOf = (server: ReturnType<typeof createFakeServer>) =>
  createE2eeSession({ userId: USER, api: server.api, keys: device.keys })

describe("暗号化の開始", () => {
  it("鍵が開いていれば startEncryption を 1 回だけ呼び、暗号化して送る状態になる", async () => {
    const server = createFakeServer()
    const session = sessionOf(server)
    expect(session.sealingKey()).toBeNull()
    expect(await session.begin()).toEqual({ key: device.state.key, sealing: true })
    await session.begin()
    expect(server.api.startEncryption).toHaveBeenCalledTimes(1)
    expect(session.sealingKey()).toEqual(device.state.key)
    expect(device.keys.rememberKeySet).toHaveBeenLastCalledWith(USER, 1, expect.objectContaining({ encryptionStarted: true }))
  })

  it("鍵が閉じていれば、サーバーを呼ばない", async () => {
    const server = createFakeServer()
    device.state.key = null
    expect(await sessionOf(server).begin()).toBeNull()
    expect(server.api.getKeySet).not.toHaveBeenCalled()
  })

  it("鍵が閉じている間の同期は、始めたと知っていて、作り直しを知らないときだけできる", async () => {
    const server = createFakeServer()
    const { key } = device.state
    device.state.key = null
    // 始めたと知らない
    expect(sessionOf(server).closedGeneration()).toBeNull()

    device.state.started = true
    const session = sessionOf(server)
    await session.load()
    expect(session.closedGeneration()).toBe(1)
    device.state.key = key
    expect(session.closedGeneration()).toBeNull()

    // 作り直されたと知って鍵を捨てた後は、前の世代の値を送らない
    server.state.keySet!.generation = 2
    await session.begin()
    expect(device.state.key).toBeNull()
    expect(session.closedGeneration()).toBeNull()
  })

  it("暗号化を止めるスイッチは始めていない利用者だけを止める（平文で同期を続ける）", async () => {
    const server = createFakeServer()
    server.state.canStart = false
    expect(await sessionOf(server).begin()).toMatchObject({ sealing: false })
    server.state.keySet!.encryptionStartedAt = new Date()
    expect(await sessionOf(server).begin()).toMatchObject({ sealing: true })
  })

  it("始めた後に鍵が閉じたら、積む値の鍵を求めると断る（オフラインで開き直しても、写しから分かる）", async () => {
    device.state.started = true
    const session = sessionOf(createFakeServer())
    await session.load()
    expect(session.sealingKey()).toEqual(device.state.key)
    device.state.key = null
    expect(() => session.sealingKey()).toThrow(KeyClosedError)
  })

  it.each([
    ["世代が上がった", (s: ReturnType<typeof createFakeServer>) => (s.state.keySet!.generation = 2)],
    ["作り直しの後で鍵がない", (s: ReturnType<typeof createFakeServer>) => (s.state.keySet!.ready = false)],
    ["鍵の組がない", (s: ReturnType<typeof createFakeServer>) => (s.state.keySet = null)],
  ])("%sら、鍵を捨てて何も始めない", async (_label, change) => {
    const server = createFakeServer()
    change(server)
    expect(await sessionOf(server).begin()).toBeNull()
    expect(device.keys.discard).toHaveBeenCalledWith(USER)
    expect(server.api.startEncryption).not.toHaveBeenCalled()
  })

  it("鍵を開き直すたびに、サーバーの状態を読み直す", async () => {
    const server = createFakeServer()
    const session = sessionOf(server)
    await session.begin()
    await session.migrate(() => false)
    expect(session.isMigrated()).toBe(true)
    // グループが消えて、移行済みでなくなった
    server.state.keySet!.migratedAt = null
    await device.reopen()
    await session.begin()
    expect(session.isMigrated()).toBe(false)
  })
})

describe("既存のデータの移行", () => {
  it("平文の行（論理削除された行・親が個人のリストの商品を含む）を全部暗号化し直して、移行済みにする", async () => {
    const rows = [
      row("a", "牛乳", { values: { name: "牛乳", memo: "" } }),
      row("b", "食品", { table: "tags" }),
      row("c", "週末", { table: "shopping_lists", values: { name: "週末", location: "駅前" } }),
      row("d", "卵", { table: "list_items" }),
    ]
    const server = createFakeServer(structuredClone(rows))
    const session = sessionOf(server)
    await session.begin()
    expect(await session.migrate(() => false)).toBe("done")
    expect(server.state.keySet!.migratedAt).not.toBeNull()
    for (const [i, stored] of server.state.rows.entries()) {
      expect(Object.values(stored.values).every((v) => v.startsWith("e1.p1."))).toBe(true)
      expect(await openRecord(device.state.key!, stored.table, stored.id, stored.values, true)).toEqual(rows[i].values)
    }
  })

  it("途中で閉じても続きから移行する（残りの平文の行だけを送る）", async () => {
    const server = createFakeServer(Array.from({ length: E2EE_MIGRATION_BATCH + 5 }, (_, i) => row(`r${i}`, `n${i}`)))
    const first = sessionOf(server)
    await first.begin()
    expect(await first.migrate(() => server.api.reencrypt.mock.calls.length >= 1)).toBe("paused")
    expect(server.state.keySet!.migratedAt).toBeNull()

    const second = sessionOf(server)
    await second.begin()
    expect(await second.migrate(() => false)).toBe("done")
    expect(server.api.reencrypt.mock.calls.map(([input]) => input.rows.length)).toEqual([E2EE_MIGRATION_BATCH, 5])
  })

  it("途中で鍵が閉じたら、そこで止まる", async () => {
    const server = createFakeServer([row("a", "牛乳")])
    const session = sessionOf(server)
    await session.begin()
    server.api.pendingRows.mockImplementationOnce(async () => {
      device.state.key = null
      return { rows: [row("a", "牛乳")] }
    })
    expect(await session.migrate(() => false)).toBe("paused")
    expect(server.api.reencrypt).not.toHaveBeenCalled()
    expect(server.state.rows[0].values.name).toBe("牛乳")
  })

  it("終わりの判定までに平文が増えていたら、続きを移行する", async () => {
    const server = createFakeServer([row("a", "牛乳")])
    const session = sessionOf(server)
    await session.begin()
    const complete = server.api.completeMigration.getMockImplementation()!
    server.api.completeMigration.mockImplementationOnce(async () => {
      server.state.rows.push(row("late", "卵"))
      return complete()
    })
    expect(await session.migrate(() => false)).toBe("done")
    expect(server.state.rows.every((r) => r.values.name.startsWith("e1."))).toBe(true)
  })

  it("1 行も書けないことが続いたら打ち切る（同じ行を送り続けない）", async () => {
    const server = createFakeServer([row("a", "牛乳")])
    server.api.reencrypt.mockResolvedValue({ updated: 0, skipped: 1 })
    const session = sessionOf(server)
    await session.begin()
    await expect(session.migrate(() => false)).rejects.toBeInstanceOf(MigrationStalledError)
    expect(server.api.reencrypt.mock.calls.length).toBeLessThanOrEqual(3)
    expect(server.api.completeMigration).not.toHaveBeenCalled()
  })

  it("移行済みと知っていれば、もう呼ばない", async () => {
    const server = createFakeServer()
    const session = sessionOf(server)
    await session.begin()
    await session.migrate(() => false)
    await session.migrate(() => false)
    expect(server.api.pendingRows).toHaveBeenCalledTimes(1)
  })
})
