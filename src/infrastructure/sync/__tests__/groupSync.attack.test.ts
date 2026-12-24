// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createItem } from "@/infrastructure/local/catalogRepository"
import { addNewItemToList, createList } from "@/infrastructure/local/shoppingRepository"
import { ShoppingMemosDB } from "@/lib/db"
import { generateGroupKey, type GroupKey, type ValueKey } from "@/modules/e2ee/domain/crypto"
import type { E2eeTable } from "@/modules/e2ee/domain/encryptedColumns"
import { parseE1Envelope } from "@/shared/schemas/e2ee"
import type { SyncPushInput, SyncPushOutput } from "@/shared/schemas/sync"
import { openRow } from "@/test/openRow"
import { createGroupDevice, TIME } from "./groupDevice"

/** 端末のエンジンと鍵束への攻撃（#300 の 2.1〜2.3）。サーバーの偽り・鍵の期限切れ・入れ替えとの重なり・通信の失敗 */
const GROUP = "22222222-2222-4222-8222-222222222222"
const OTHER_GROUP = "33333333-3333-4333-8333-333333333333"

let db: ShoppingMemosDB
let device: Awaited<ReturnType<typeof createGroupDevice>>

type Sent = SyncPushInput["operations"][number]

beforeEach(() => {
  db = new ShoppingMemosDB(`group-sync-attack-${crypto.randomUUID()}`)
})
afterEach(async () => {
  await device.engine.stop()
  vi.restoreAllMocks()
  await db.delete()
})

/** 版 1 の鍵を持つ、切り替え済みのグループ */
async function encrypted() {
  device = await createGroupDevice(db)
  const key = generateGroupKey(GROUP, 1)
  await device.server.putKey(key, "self")
  await device.receive()
  device.push.mockClear()
  return { ...device, key }
}

const applied = async ({ operations }: SyncPushInput): Promise<SyncPushOutput> => ({
  serverTime: TIME,
  results: operations.map(({ opId }) => ({ opId, status: "applied" as const })),
})
const add = (name: string, groupId?: string) =>
  createItem(device.store, { name, quantity: 1, tagIds: [], ...(groupId ? { groupId } : {}) })
const sent = (): Sent[] => device.push.mock.calls.flatMap(([input]) => input.operations)
const sentText = () => JSON.stringify(device.push.mock.calls)
const nameOf = (key: ValueKey | GroupKey, op: Sent, table: E2eeTable = "items") =>
  openRow(key, table, op.entityId, (op.patch as { name: string }).name)
const keyIdOf = (op: Sent) => {
  const envelope = parseE1Envelope((op.patch as { name: string }).name)
  return envelope?.scope === "group" ? envelope.keyId : envelope?.scope
}
const statuses = async () => (await db.syncQueue.orderBy("seq").toArray()).map(({ status }) => status)

describe("偽の鍵と偽の状態", () => {
  it("版 1 の鍵を持つ端末は、公開鍵で包んだだけの偽の版 2 を使わず、平文も偽の鍵の値も送らない", async () => {
    await encrypted()
    await add("卵", GROUP)
    const fake = generateGroupKey(GROUP, 2)
    // 鎖（前の版の包み）を作れないサーバーの鍵
    await device.server.putKey(fake, "sealed")
    device.push.mockImplementation(async ({ operations }) => ({
      serverTime: TIME,
      results: operations.map(({ opId }) => ({ opId, status: "rejected" as const, reason: "E2EE_GROUP_KEY_OUTDATED" })),
    }))

    await device.receive()
    await device.receive()

    expect(sentText()).not.toContain("卵")
    expect(sentText()).not.toContain(`e1.g${fake.keyId}.`)
    expect(await statuses()).toEqual(["waitingForKey"])
    expect(device.keyring.getView().currentKey(GROUP)).toBeNull()
    await expect(add("塩", GROUP)).rejects.toThrow()
  })

  it("切り替え済みのグループを平文だと偽られた後に書いた値も、グループの鍵で送る", async () => {
    const { key } = await encrypted()
    Object.assign(device.server.groups.get(GROUP)!, { state: "plain", currentKeyId: null, chain: [] })
    await device.receive()

    await add("卵", GROUP)
    await device.engine.sync()

    expect(sentText()).not.toContain("卵")
    expect(sent().map(keyIdOf)).toEqual([key.keyId])
  })

  it("今の鍵の ID に別のグループの鍵を指されても、その鍵ではグループの値を書かない", async () => {
    await encrypted()
    const other = generateGroupKey(OTHER_GROUP, 1)
    await device.server.putKey(other, "self")
    await device.receive()
    device.server.groups.get(GROUP)!.currentKeyId = other.keyId
    await device.receive()

    await expect(add("卵", GROUP)).rejects.toThrow()
    expect([await db.items.count(), await db.syncQueue.count()]).toEqual([0, 0])
  })
})

describe("pull の途中で抜けたグループ", () => {
  it("行と鍵を残さず、未送信の変更は送らずに送信できなかった変更として残す。ほかのグループの行・鍵・変更はそのまま", async () => {
    await encrypted()
    const other = generateGroupKey(OTHER_GROUP, 1)
    await device.server.putKey(other, "self")
    await device.receive()
    const pullPage = device.pull.getMockImplementation()!
    // 1 ページ目を取っている間に両方のグループへ書き、2 ページ目の前に片方を抜ける
    device.pull.mockImplementationOnce(async (input) => {
      const page = await pullPage(input)
      await add("卵", GROUP)
      await add("塩", OTHER_GROUP)
      device.server.groups.delete(GROUP)
      return { ...page, hasMore: true }
    })
    device.push.mockClear()

    await device.engine.sync()
    expect((await db.items.toArray()).map(({ groupId }) => groupId)).toEqual([OTHER_GROUP])
    await device.engine.sync()
    expect(sent().map(keyIdOf)).toEqual([other.keyId])
    expect(await db.syncQueue.toArray()).toMatchObject([{ status: "failed", lastError: "forbidden", groupId: GROUP }])
    expect(device.keyring.getView().isMember(GROUP)).toBe(false)
    expect(device.keyring.getView().currentKey(GROUP)).toBeNull()
    expect(device.keyring.getView().currentKey(OTHER_GROUP)).toMatchObject({ keyId: other.keyId })
  })
})

describe("鍵の期限切れと入れ替えの重なり", () => {
  it("push の途中で鍵が閉じ、断られても、変更は残り、開くと送る", async () => {
    const { key } = await encrypted()
    await add("卵", GROUP)
    const next = generateGroupKey(GROUP, 2)
    device.push.mockImplementationOnce(async ({ operations }) => {
      await device.server.putKey(next, "sealed", key)
      device.close()
      return {
        serverTime: TIME,
        results: operations.map(({ opId }) => ({ opId, status: "rejected" as const, reason: "E2EE_GROUP_KEY_OUTDATED" })),
      }
    })

    await device.engine.sync()
    expect(await statuses()).toEqual(["waitingForKey"])
    expect(device.engine.getState()).toMatchObject({ pendingCount: 1, failedCount: 0 })

    device.push.mockImplementation(applied)
    device.push.mockClear()
    device.open()
    await device.engine.sync()
    expect(await nameOf(next, sent()[0])).toBe("卵")
    expect(await statuses()).toEqual([])
  })

  it("push の途中にほかのタブが積んだ変更も、入れ替えの後の鍵で送る", async () => {
    const { key } = await encrypted()
    await add("卵", GROUP)
    const next = generateGroupKey(GROUP, 2)
    device.push.mockImplementationOnce(async ({ operations }) => {
      // ほかのタブは、まだ版 1 で積む
      await add("塩", GROUP)
      await device.server.putKey(next, "sealed", key)
      return {
        serverTime: TIME,
        results: operations.map(({ opId }) => ({ opId, status: "rejected" as const, reason: "E2EE_GROUP_KEY_OUTDATED" })),
      }
    })
    device.push.mockImplementation(applied)

    await device.engine.sync()
    await device.engine.sync()

    const resent = device.push.mock.calls.slice(1).flatMap(([input]) => input.operations)
    expect(await Promise.all(resent.map((op) => nameOf(next, op)))).toEqual(["卵", "塩"])
    expect(await statuses()).toEqual([])
  })

  it("pull の途中で鍵が入れ替わったら、次に書く値は新しい鍵になる", async () => {
    const { key } = await encrypted()
    const next = generateGroupKey(GROUP, 2)
    const pull = device.pull.getMockImplementation()!
    device.pull.mockImplementationOnce(async (input) => {
      await device.server.putKey(next, "sealed", key)
      return pull(input)
    })

    await device.engine.sync()
    await add("卵", GROUP)
    await device.engine.sync()

    expect(sent().map(keyIdOf)).toEqual([next.keyId])
  })
})

describe("通信の失敗", () => {
  it("答えの届かなかった push は、変更を残して、同じ ID・同じ値で送り直す", async () => {
    await encrypted()
    await add("卵", GROUP)
    device.push.mockRejectedValueOnce(new Error("Failed to fetch"))

    await device.engine.sync()
    expect(await statuses()).toEqual(["pending"])
    expect(device.engine.getState()).toMatchObject({ pendingCount: 1, failedCount: 0, isOnline: false })

    await device.engine.sync()
    const [first, second] = sent()
    expect(second).toEqual(first)
    expect(await statuses()).toEqual([])
  })

  it("状態を取れないまま同期を繰り返しても、1 回に取りにいく回数は増えず、値は送らない", async () => {
    const { key } = await encrypted()
    await add("卵", GROUP)
    await db.syncQueue.toCollection().modify({ status: "waitingForKey" })
    await device.server.putKey(generateGroupKey(GROUP, 2), "sealed", key)
    device.server.api.getState.mockRejectedValue(new Error("Failed to fetch"))
    device.server.api.getState.mockClear()

    const counts: number[] = []
    for (let i = 0; i < 4; i++) {
      device.server.api.getState.mockClear()
      await device.engine.sync()
      counts.push(device.server.api.getState.mock.calls.length)
    }

    expect(Math.max(...counts)).toBeLessThanOrEqual(3)
    expect(counts[3]).toBeLessThanOrEqual(counts[1])
    expect(device.push).not.toHaveBeenCalled()
    expect(await statuses()).toEqual(["waitingForKey"])
  })
})

describe("複数のグループとリスト", () => {
  it("鍵待ちのグループのリストと商品は待たせ、個人とほかのグループの変更は送る", async () => {
    const { key } = await encrypted()
    const other = generateGroupKey(OTHER_GROUP, 1)
    await device.server.putKey(other, "self")
    await device.receive()
    device.server.groups.get(GROUP)!.rotationNeeded = true
    await device.receive()
    device.push.mockClear()

    const list = await createList(device.store, { name: "週末", groupId: GROUP })
    await addNewItemToList(device.store, { listId: list.id, name: "パン", quantity: 1 })
    await add("米")
    await add("塩", OTHER_GROUP)
    await device.engine.sync()

    expect(sent().map(keyIdOf).sort()).toEqual([other.keyId, "personal"].sort())
    const held = await db.syncQueue.orderBy("seq").toArray()
    expect(held.map(({ entity }) => entity)).toEqual(["list", "item", "listItem"])
    expect(device.engine.getState()).toMatchObject({ pendingCount: 3, failedCount: 0 })

    // 入れ替えが済んだら、リストから順に送る
    device.server.groups.get(GROUP)!.rotationNeeded = false
    const next = generateGroupKey(GROUP, 2)
    await device.server.putKey(next, "sealed", key)
    device.push.mockClear()
    await device.receive()
    await device.engine.sync()

    expect(sent().map(({ entity }) => entity)).toEqual(["list", "item", "listItem"])
    expect(sent().map(keyIdOf)).toEqual([next.keyId, next.keyId, next.keyId])
    expect(await statuses()).toEqual([])
  })
})
