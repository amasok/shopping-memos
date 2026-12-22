import "fake-indexeddb/auto"
import { afterEach, describe, expect, it, vi } from "vitest"
import { deleteUserDb, getUserDb } from "@/lib/db/userDb"
import type { SyncQueueItem } from "@/lib/db"
import { resetUserDbAfter, syncLockName, UnsentChangesError, userDbExists } from "../deviceCleanup"

/** 個人のデータを消して作り直すときの、端末のデータの消し方（#299 の 2.4） */
const USER = "user-a"

afterEach(() => deleteUserDb(USER))

async function seed(queue = 0) {
  const db = getUserDb(USER)
  const at = new Date()
  await db.tags.add({ id: "t1", name: "食品", createdAt: at, updatedAt: at } as never)
  for (let i = 0; i < queue; i++) await db.syncQueue.add(op(i))
  return db
}

function op(i: number): SyncQueueItem {
  return {
    id: `op${i}`,
    seq: i + 1,
    entity: "item",
    entityId: `e${i}`,
    type: "create",
    clientTime: new Date().toISOString(),
    retryCount: 0,
    status: "pending",
  }
}

describe("resetUserDbAfter", () => {
  it("同期のロックの中でサーバーの作業をし、成功したら端末のデータを空にする", async () => {
    const db = await seed()
    const locked: string[] = []
    const locks = {
      request: async (name: string, work: () => Promise<unknown>) => {
        locked.push(name)
        return work()
      },
    }
    const work = vi.fn(async () => expect(await db.tags.count()).toBe(1))
    await resetUserDbAfter(USER, work, locks as never)
    expect(locked).toEqual([syncLockName(USER)])
    expect(work).toHaveBeenCalledTimes(1)
    for (const table of getUserDb(USER).tables) expect(await table.count()).toBe(0)
  })

  it("サーバーの作業が失敗したら、端末のデータを消さない", async () => {
    const db = await seed()
    await expect(resetUserDbAfter(USER, async () => Promise.reject(new Error("x")), null)).rejects.toThrow("x")
    expect(await db.tags.count()).toBe(1)
  })

  it("送っていない変更があれば、サーバーにも頼まない", async () => {
    const db = await seed(2)
    const work = vi.fn()
    await expect(resetUserDbAfter(USER, work, null)).rejects.toBeInstanceOf(UnsentChangesError)
    expect(work).not.toHaveBeenCalled()
    expect(await db.tags.count()).toBe(1)
  })

  it("サーバーの作業の間に積まれた変更（グループの商品など）は、次の同期で送れるように残す", async () => {
    const db = await seed()
    await resetUserDbAfter(USER, () => db.syncQueue.add(op(0)), null)
    expect(await getUserDb(USER).syncQueue.count()).toBe(1)
    expect(await getUserDb(USER).tags.count()).toBe(0)
  })

  it("ユーザーの DB がなければ、作らずに済ませる", async () => {
    const work = vi.fn(async () => {})
    await resetUserDbAfter(USER, work, null)
    expect(work).toHaveBeenCalledTimes(1)
    expect(await userDbExists(USER)).toBe(false)
  })
})
