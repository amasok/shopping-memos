// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { updateItem } from "@/infrastructure/local/catalogRepository"
import { ShoppingMemosDB } from "@/lib/db"
import { generateGroupKey } from "@/modules/e2ee/domain/crypto"
import type { E2eeTable } from "@/modules/e2ee/domain/encryptedColumns"
import { groupValue } from "@/test/groupKeyDevice"
import { openRow } from "@/test/openRow"
import type { SyncEngine } from "../SyncEngine"
import { createGroupDevice, TIME } from "./groupDevice"

/**
 * 切り替えの前から開いていない端末に残った、グループの平文の行と変更（#438 の design.md の D4「消さないもの」）。
 * 切り替えを始める・終える処理は消したが、切り替えの済んだグループの端末にはまだ残っていることがある。
 * 未送信の変更は groupQueue.test.ts、版 1 の鍵の受け取りは groupKeyring.test.ts
 */
const GROUP = "22222222-2222-4222-8222-222222222222"
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const [ITEM, TAG, LIST, LIST_ITEM] = [1, 2, 3, 4].map(uuid)

/** 鍵の入れ替えはしない */
const groupWork = { rotate: async () => {} }

let db: ShoppingMemosDB
let engine: SyncEngine

/** 平文のころに 1 回同期した端末 */
async function plainDevice() {
  const device = await createGroupDevice(db, { groupWork })
  engine = device.engine
  const base = { groupId: GROUP, createdAt: TIME, updatedAt: TIME, deletedAt: null }
  device.server.addPlain(GROUP)
  await device.receive({
    items: [{ ...base, id: ITEM, name: "卵", memo: "10 個", quantity: 1, tagIds: [TAG], purchasedAt: null }],
    tags: [{ ...base, id: TAG, name: "食品" }],
    lists: [{ ...base, id: LIST, name: "週末", location: "駅前", purchasedAt: null }],
    listItems: [{ ...base, id: LIST_ITEM, listId: LIST, name: "パン", memo: null, quantity: 1, checked: false }],
  })
  return device
}

/** 端末を閉じている間に、前の版のアプリを使うほかのメンバーが切り替えを終えた。サーバーから行は届かない */
async function switchOver(device: Awaited<ReturnType<typeof plainDevice>>) {
  const key = generateGroupKey(GROUP, 1)
  await device.server.putKey(key, "sealed")
  await device.receive()
  return key
}

beforeEach(() => {
  db = new ShoppingMemosDB(`group-leftovers-${crypto.randomUUID()}`)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await engine.stop()
  await db.delete()
})

describe("切り替えの前から開いていない端末", () => {
  it("端末に残った平文の行は、どの表も、受け取った版 1 の鍵の値になる", async () => {
    const device = await plainDevice()
    expect((await db.items.get(ITEM))?.name).toBe("卵")
    const key = await switchOver(device)

    const stored = async (): Promise<[E2eeTable, string, string][]> => [
      ["items", ITEM, (await db.items.get(ITEM))!.name],
      ["tags", TAG, (await db.tags.get(TAG))!.name],
      ["shopping_lists", LIST, (await db.lists.get(LIST))!.name],
      ["list_items", LIST_ITEM, (await db.listItems.get(LIST_ITEM))!.name],
    ]
    const names = await Promise.all((await stored()).map(([table, id, value]) => openRow(key, table, id, value)))
    expect(names).toEqual(["卵", "食品", "週末", "パン"])
    expect((await db.items.get(ITEM))!.memo).toMatch(/^e1\.g/)
    expect((await db.lists.get(LIST))!.location).toMatch(/^e1\.g/)
    expect(await device.names(GROUP)).toEqual(["卵"])
  })

  it("送信できなかった変更の平文も、変更を残したまま、版 1 の鍵の値になる", async () => {
    const device = await plainDevice()
    await updateItem(device.store, { id: ITEM, name: "有精卵" })
    await db.syncQueue.toCollection().modify({ status: "failed", lastError: "conflict" })
    const [before] = await db.syncQueue.toArray()
    expect(before.patch).toEqual({ name: "有精卵" })
    const key = await switchOver(device)

    const queue = await db.syncQueue.toArray()
    expect(queue).toMatchObject([{ id: before.id, status: "failed", lastError: "conflict" }])
    expect(await openRow(key, "items", ITEM, queue[0].patch!.name as string)).toBe("有精卵")
  })

  it("グループの名前の写しが平文のままで、一覧の取得に 1 回失敗しても、その同期の中で取り直す", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const group = { id: GROUP, createdAt: TIME, updatedAt: TIME, memberCount: 1 }
    const getGroups = vi.fn(async () => [{ ...group, name: "家族" }])
    const device = await createGroupDevice(db, { groupWork, getGroups })
    engine = device.engine
    device.server.addPlain(GROUP)
    await device.receive()
    expect((await db.groups.get(GROUP))?.name).toBe("家族")

    const key = generateGroupKey(GROUP, 1)
    const name = await groupValue(key, { table: "groups", column: "name", rowId: GROUP }, "家族")
    await device.server.putKey(key, "sealed")
    getGroups.mockRejectedValueOnce(new Error("network")).mockResolvedValue([{ ...group, name }])
    await device.receive()
    expect((await db.groups.get(GROUP))?.name).toBe(name)
  })
})
