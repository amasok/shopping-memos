import "fake-indexeddb/auto"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { SyncQueueItem } from "@/lib/db"
import { deleteUserDb, getUserDb } from "@/lib/db/userDb"
import { readResetCopy, ResetCopySaveError, saveResetCopy } from "@/infrastructure/sync/resetCopy"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { generateDataKey, importAesKey } from "@/modules/e2ee/domain/crypto"
import { resetUserDbAfter, syncLockName, userDbExists } from "../deviceCleanup"

/** 個人のデータを消して作り直すときの、端末のデータの片づけ方（#299 の 2.4・3.7） */
const USER = "user-a"
const GROUP = "22222222-2222-4222-8222-222222222222"

afterEach(async () => {
  vi.restoreAllMocks()
  keyVault.clear()
  await deleteUserDb(USER)
})

async function openKey() {
  const dataKey = await importAesKey(generateDataKey())
  keyVault.setOpen(
    { userId: USER, generation: 1, method: "prf", dataKey, lastUsedAt: Date.now() },
    keyVault.epoch(USER)
  )
}

async function seed() {
  const db = getUserDb(USER)
  const at = new Date()
  await db.tags.add({ id: "t1", name: "食品", createdAt: at, updatedAt: at } as never)
  await db.items.add({ id: "g1", name: "卵", quantity: 1, tagIds: [], groupId: GROUP, createdAt: at, updatedAt: at })
  await db.meta.put({ key: "dataGeneration", value: 1 })
  return db
}

const op = (id: string, over: Partial<SyncQueueItem>): SyncQueueItem => ({
  id,
  seq: 1,
  entity: "item",
  entityId: `e-${id}`,
  type: "create",
  clientTime: new Date().toISOString(),
  retryCount: 0,
  status: "pending",
  ...over,
})

describe("resetUserDbAfter", () => {
  it("同期のロックの中でサーバーの作業をし、成功したら端末の個人の行を消す", async () => {
    const db = await seed()
    const locked: string[] = []
    const locks = {
      request: async (name: string, _options: object, work: (lock: unknown) => Promise<unknown>) => {
        locked.push(name)
        return work({})
      },
    }
    let tagsDuring = 0
    await resetUserDbAfter(
      USER,
      async () => {
        tagsDuring = await db.tags.count()
        return 2
      },
      { locks: locks as never }
    )
    expect(locked).toEqual([syncLockName(USER)])
    expect(tagsDuring).toBe(1)
    expect(await db.tags.count()).toBe(0)
    expect(await db.items.count()).toBe(1)
  })

  it("鍵が開いていれば、サーバーに頼む前に写し、終わったら書き戻す状態にして鍵を捨てる", async () => {
    const db = await seed()
    await openKey()
    let during: unknown
    await resetUserDbAfter(
      USER,
      async () => {
        during = (await readResetCopy(db))?.rowCount
        return 2
      },
      { locks: null }
    )
    expect(during).toBe(1)
    expect(await readResetCopy(db)).toMatchObject({ phase: "restore", generation: 1, rowCount: 1 })
    expect(keyVault.getSnapshot().open).toBeNull()
  })

  it("写しを置けなければ、サーバーに頼まない", async () => {
    const db = await seed()
    await openKey()
    vi.spyOn(db.keyStore, "put").mockRejectedValue(new DOMException("full", "QuotaExceededError"))
    const work = vi.fn(async () => 2)
    await expect(resetUserDbAfter(USER, work, { locks: null })).rejects.toBeInstanceOf(ResetCopySaveError)
    expect(work).not.toHaveBeenCalled()
    expect(await db.tags.count()).toBe(1)
  })

  it("写しを置けない端末でも、写しを残さないと選べば実行でき、前に写した分は書き戻しに残る", async () => {
    const db = await seed()
    await openKey()
    await saveResetCopy(db, USER, { version: 1, key: keyVault.getSnapshot().open!.dataKey })
    await db.tags.add({ id: "t2", name: "後から足した", createdAt: new Date(), updatedAt: new Date() } as never)
    // 大きくなった写しは置けない
    vi.spyOn(crypto.subtle, "encrypt").mockRejectedValue(new DOMException("full", "QuotaExceededError"))
    await expect(resetUserDbAfter(USER, async () => 2, { locks: null })).rejects.toBeInstanceOf(ResetCopySaveError)
    await resetUserDbAfter(USER, async () => 2, { locks: null, withoutCopy: true })
    expect(await db.tags.count()).toBe(0)
    expect(await readResetCopy(db)).toMatchObject({ phase: "restore", rowCount: 1 })
  })

  it("サーバーの作業が失敗したら、端末のデータを消さない", async () => {
    const db = await seed()
    await expect(resetUserDbAfter(USER, async () => Promise.reject(new Error("x")), { locks: null })).rejects.toThrow("x")
    expect(await db.tags.count()).toBe(1)
  })

  it("未送信の変更があっても作り直せて、グループの変更は次の同期で送れるように残る", async () => {
    const db = await seed()
    await db.syncQueue.bulkAdd([
      op("mine", { patch: { name: "牛乳" } }),
      op("ours", { patch: { name: "卵", groupId: GROUP }, groupScoped: true }),
    ])
    await resetUserDbAfter(USER, async () => 2, { locks: null })
    expect((await db.syncQueue.toArray()).map((o) => o.id)).toEqual(["ours"])
  })

  it("ユーザーの DB がなければ、作らずに済ませる", async () => {
    const work = vi.fn(async () => 2)
    await resetUserDbAfter(USER, work, { locks: null })
    expect(work).toHaveBeenCalledTimes(1)
    expect(await userDbExists(USER)).toBe(false)
  })
})
