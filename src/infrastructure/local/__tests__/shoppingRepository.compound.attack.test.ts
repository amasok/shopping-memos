// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ShoppingMemosDB, type SyncQueueItem } from "@/lib/db"
import { compoundPatchSchemas } from "@/modules/sync/application/pushPatches"
import { REQUEST_LIMITS, TEXT_LIMITS } from "@/shared/schemas/limits"
import { syncPushOperationSchema } from "@/shared/schemas/sync"
import { createClock } from "../clock"
import type { LocalStore } from "../repository"
import { finishShopping, revertHistory } from "../shoppingRepository"

/**
 * 完了・取り消しの patch の境界（#298 段階 2。上限ちょうど・超え、実際に積まれた操作が版 2 のサーバーの検証を通ること）
 */

const NOW = Date.parse("2026-11-17T10:00:00.000Z")
const LIMIT = REQUEST_LIMITS.compoundItemIds
let database: ShoppingMemosDB
const store = (queue: boolean): LocalStore => ({ db: database, clock: createClock(0, () => NOW), queue })
const queue = async () => (await database.syncQueue.orderBy("seq").toArray()) as SyncQueueItem[]

beforeEach(() => {
  database = new ShoppingMemosDB(`repo-attack-${crypto.randomUUID()}`)
})
afterEach(async () => {
  await database.delete()
})

async function seedList(entryCount: number, status: "in_progress" | "completed" = "in_progress") {
  const listId = crypto.randomUUID()
  await database.lists.add({ id: listId, name: "買い物", status, createdAt: new Date(NOW), ...(status === "completed" ? { completedAt: new Date(NOW), purchasedAt: new Date(NOW) } : {}) })
  await database.listItems.bulkAdd(
    Array.from({ length: entryCount }, (_, i) => ({
      id: crypto.randomUUID(), listId, name: `品${i}`, quantity: 1, tagIds: [], checked: true, createdAt: new Date(NOW),
    }))
  )
  await database.items.bulkAdd(
    Array.from({ length: entryCount }, (_, i) => ({
      id: crypto.randomUUID(), name: `品${i}`, quantity: 1, tagIds: [], createdAt: new Date(NOW), updatedAt: new Date(NOW),
    }))
  )
  return listId
}

describe("複合操作の patch の上限（#298 段階 2）", () => {
  it("書き換える商品とチェック済みの商品がちょうど上限なら完了でき、積まれた操作は版 2 の sync.push の検証を通る", async () => {
    const listId = await seedList(LIMIT)
    await finishShopping(store(true), listId, "あ".repeat(TEXT_LIMITS.location))
    const [op] = await queue()
    expect((op.patch as { itemIds: string[] }).itemIds).toHaveLength(LIMIT)
    expect((op.patch as { checkedEntryIds: string[] }).checkedEntryIds).toHaveLength(LIMIT)
    expect(compoundPatchSchemas.finishShopping.safeParse(op.patch).success).toBe(true)
    // 入力の検証（patch の大きさは compoundRecordBytes まで）
    const parsed = syncPushOperationSchema.safeParse({
      opId: crypto.randomUUID(), entity: op.entity, entityId: op.entityId, type: op.type, patch: op.patch, clientTime: op.clientTime,
    })
    expect(parsed.success).toBe(true)
  })

  it("チェック済みのリストの商品だけが上限を超えると、商品が少なくても完了を断り、何も書き換えない", async () => {
    const listId = await seedList(LIMIT + 1)
    // カタログの商品を 1 つだけにして、itemIds は上限内、checkedEntryIds だけ超える形にする
    await database.items.clear()
    const before = await database.listItems.toArray()
    await expect(finishShopping(store(true), listId, undefined)).rejects.toThrow()
    expect(await database.listItems.toArray()).toEqual(before)
    expect((await database.lists.get(listId))?.status).toBe("in_progress")
    expect(await queue()).toEqual([])
  })

  it("同じ上限超えでもゲスト (キューなし) は完了できる", async () => {
    const listId = await seedList(LIMIT + 1)
    await finishShopping(store(false), listId, undefined)
    expect((await database.lists.get(listId))?.status).toBe("completed")
    expect(await queue()).toEqual([])
  })

  it("取り消しは書き換える商品がちょうど上限なら通り、積まれた操作は検証を通る", async () => {
    const listId = await seedList(LIMIT, "completed")
    await database.items.toCollection().modify({ purchasedAt: new Date(NOW) })
    await revertHistory(store(true), listId)
    const [op] = await queue()
    expect((op.patch as { itemIds: string[] }).itemIds).toHaveLength(LIMIT)
    expect(compoundPatchSchemas.revertHistory.safeParse(op.patch).success).toBe(true)
  }, 30000)

  it("取り消しは上限 + 1 で断り、何も戻さない。ゲストは上限を超えても戻せる", async () => {
    const over = await seedList(LIMIT + 1, "completed")
    await database.items.toCollection().modify({ purchasedAt: new Date(NOW) })
    const itemsBefore = await database.items.toArray()
    await expect(revertHistory(store(true), over)).rejects.toThrow()
    expect(await database.items.toArray()).toEqual(itemsBefore)
    expect((await database.lists.get(over))?.status).toBe("completed")
    expect(await queue()).toEqual([])
    await revertHistory(store(false), over)
    expect((await database.lists.get(over))?.status).not.toBe("completed")
  }, 30000)
})
