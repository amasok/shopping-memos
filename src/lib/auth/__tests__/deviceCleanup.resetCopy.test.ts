import "fake-indexeddb/auto"
import Dexie from "dexie"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { SyncQueueItem } from "@/lib/db"
import { getMeta } from "@/lib/db/meta"
import { deleteUserDb, getUserDb } from "@/lib/db/userDb"
import { readResetCopy, readResetCopyView, retirePersonalData, saveResetCopy } from "@/infrastructure/sync/resetCopy"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { generateDeviceCopyKey } from "@/modules/e2ee/domain/crypto"
import { deviceKeyStore } from "@/modules/e2ee/infrastructure/deviceKeyStore"
import { FakeLocks } from "@/test/fakeLocks"
import { newValueKey } from "@/test/valueKey"
import {
  cleanupUserDevice,
  hasResetCopy,
  readPendingUserDbDeletion,
  retryPendingUserDbDeletion,
  syncLockName,
  userDbExists,
} from "../deviceCleanup"
import { readLastKnownUser } from "../lastKnownUser"

/** 作り直しの写しがある端末の後始末（#299 の 3.7「写しを消さない」） */
const A = "user-a"

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal("caches", { delete: vi.fn(async () => true) })
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  keyVault.clear()
  await deleteUserDb(A)
})

async function seed() {
  const db = getUserDb(A)
  const at = new Date()
  await db.tags.add({ id: "t1", name: "食品", createdAt: at, updatedAt: at } as never)
  const key = await newValueKey(1)
  await saveResetCopy(db, A, key)
  await deviceKeyStore.write(A, { generation: 1, method: "prf", dataKey: key.key, lastUsedAt: Date.now() })
}

describe("作り直しの写しがある利用者の後始末", () => {
  it("違うユーザーでログインしても写しのある DB は消さず、鍵だけを消す。A で戻ると続きから書き戻せる", async () => {
    await seed()
    await cleanupUserDevice(A, { locks: null })
    expect(await userDbExists(A)).toBe(true)
    expect(await deviceKeyStore.read(A)).toBeNull()
    expect(readPendingUserDbDeletion()).toEqual([A])

    // 次の起動の消し直しでも残る
    await retryPendingUserDbDeletion()
    expect(await readResetCopyView(A)).toMatchObject({ phase: "preparing", rowCount: 1 })

    await retirePersonalData(getUserDb(A), A, 2, null)
    expect(await readResetCopy(getUserDb(A))).toMatchObject({ phase: "restore", rowCount: 1 })
  })

  it("消えると確かめたログアウトでは、DB ごと消す", async () => {
    await seed()
    await cleanupUserDevice(A, { locks: null, discardResetCopy: true })
    expect(await userDbExists(A)).toBe(false)
    expect(readPendingUserDbDeletion()).toEqual([])
  })

  it("確かめた作り直しの写しはロックを取れなくても消える", async () => {
    await seed()
    vi.spyOn(console, "error").mockImplementation(() => {})
    const locks = new FakeLocks()
    const release = locks.hold(syncLockName(A))

    await cleanupUserDevice(A, { locks, timeoutMs: 50, discardResetCopy: true, ifLeft: "recount" })
    expect(await readResetCopyView(A)).toBeNull()
    expect(await userDbExists(A)).toBe(true)
    expect(readPendingUserDbDeletion()).toEqual([A])

    release()
    await retryPendingUserDbDeletion(200, locks)
    expect(await userDbExists(A)).toBe(false)
    expect(readPendingUserDbDeletion()).toEqual([])
  })

  it("消えると確かめていなければ、ロックを取れないときも写しを残す", async () => {
    await seed()
    vi.spyOn(console, "error").mockImplementation(() => {})
    const locks = new FakeLocks()
    locks.hold(syncLockName(A))
    await cleanupUserDevice(A, { locks, timeoutMs: 50 })
    expect(await readResetCopyView(A)).not.toBeNull()
  })

  it("写しがあるか確かめられないときは、DB を残して次の起動に回す", async () => {
    await seed()
    const get = vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(() => {
      throw new DOMException("broken", "UnknownError")
    })
    await cleanupUserDevice(A, { locks: null, timeoutMs: 100 })
    get.mockRestore()
    expect(await readResetCopyView(A)).not.toBeNull()
    expect(readPendingUserDbDeletion()).toEqual([A])
  })

  it("グループの鍵の写しだけがあるときも、確かめるまで残し、確かめたらロックを取れなくても消す（#300）", async () => {
    await seed()
    const store = getUserDb(A).keyStore
    await store.delete("resetCopy")
    const key = await generateDeviceCopyKey()
    await store.put({
      id: "groupKeyResetCopy", generation: 1, createdAt: new Date(), revision: "r1", key, sealed: new Uint8Array([1]),
    })
    await cleanupUserDevice(A, { locks: null })
    expect(await userDbExists(A)).toBe(true)
    expect(await hasResetCopy(A)).toBe(true)

    vi.spyOn(console, "error").mockImplementation(() => {})
    const locks = new FakeLocks()
    locks.hold(syncLockName(A))
    await cleanupUserDevice(A, { locks, timeoutMs: 50, discardResetCopy: true, ifLeft: "recount" })
    expect(await userDbExists(A)).toBe(true)
    expect(await hasResetCopy(A)).toBe(false)
  })

  describe("未送信の変更を捨てると選んだとき（#345）", () => {
    const op = (n: number, over: Partial<SyncQueueItem>): SyncQueueItem => ({
      id: `q${n}`, seq: n, entity: "tag", entityId: "t1", type: "update", patch: { name: "x" },
      clientTime: new Date().toISOString(), retryCount: 0, status: "pending", ...over,
    })

    /** ロックをすぐに断る（期限を短くすると、混んだ機械では捨てる処理まで時間切れになる） */
    const refusing = { request: () => Promise.reject(new Error("held")) }

    /** 写しを取った後に、t1 の名前を変え、t2 とリスト（商品 1 つ）を足した */
    async function seedUnsent() {
      await seed()
      const db = getUserDb(A)
      const at = new Date()
      await db.tags.add({ id: "t2", name: "日用品", createdAt: at, updatedAt: at } as never)
      await db.lists.add({ id: "l1", name: "週末", status: "in_progress", createdAt: at, updatedAt: at } as never)
      await db.listItems.add({ id: "e1", listId: "l1", name: "米", tagIds: [], createdAt: at, updatedAt: at } as never)
      await db.syncQueue.bulkAdd([
        op(1, {}),
        op(2, { entityId: "t2", type: "create", status: "failed" }),
        op(3, { entity: "list", entityId: "l1", type: "create", status: "waitingForKey" }),
        op(4, { entity: "listItem", entityId: "e1", type: "create", patch: { listId: "l1" }, status: "inflight" }),
      ])
      await db.meta.bulkPut([{ key: "cursor", value: "c1" }, { key: "cursorEpoch", value: "before" }])
      return readResetCopy(db)
    }

    async function expectDiscarded(copy: Awaited<ReturnType<typeof readResetCopy>>) {
      const db = getUserDb(A)
      expect(await db.syncQueue.count()).toBe(0)
      // 送っていない作成の行は消え、前からある行は残る。値は、次の同期で最初から取り直して戻す
      expect(await db.tags.toCollection().primaryKeys()).toEqual(["t1"])
      expect(await db.lists.count()).toBe(0)
      expect(await db.listItems.count()).toBe(0)
      expect(await getMeta(db, "cursor")).toBeUndefined()
      expect(await getMeta(db, "cursorEpoch")).not.toBe("before")
      expect(await getMeta(db, "dataGeneration")).toBe(1)
      const kept = await readResetCopy(db)
      expect(kept?.revision).toBe(copy?.revision)
      expect(kept?.sealed).toEqual(copy?.sealed)
      expect(readPendingUserDbDeletion()).toEqual([A])
    }

    it("未送信の変更だけを消し、写しは残す。作り直しの後は写しから書き戻せる", async () => {
      const copy = await seedUnsent()
      await cleanupUserDevice(A, { locks: null, discardUnsent: true })
      await expectDiscarded(copy)
      await retirePersonalData(getUserDb(A), A, 2, null)
      expect(await readResetCopy(getUserDb(A))).toMatchObject({ phase: "restore", rowCount: 1 })
    })

    it("ロックを取れなくても、未送信の変更だけを消す", async () => {
      const copy = await seedUnsent()
      vi.spyOn(console, "error").mockImplementation(() => {})
      await cleanupUserDevice(A, { locks: refusing, discardUnsent: true })
      await expectDiscarded(copy)
    })

    it("写しがなければ、DB ごと消す", async () => {
      await seedUnsent()
      await getUserDb(A).keyStore.delete("resetCopy")
      await cleanupUserDevice(A, { locks: null, discardUnsent: true })
      expect(await userDbExists(A)).toBe(false)
    })

    it("選んでいなければ（違うユーザーのログイン）、未送信の変更も残す", async () => {
      await seedUnsent()
      await cleanupUserDevice(A, { locks: null, isSignedIn: true })
      expect(await getUserDb(A).syncQueue.count()).toBe(4)
      expect(await getUserDb(A).tags.count()).toBe(2)
    })

    it("消す直前に入り直していたら、未送信の変更に触れない", async () => {
      await seedUnsent()
      // 写しがあるかを確かめ始めた後に、ほかのタブで入り直す
      let isBack = false
      const actual = Dexie.getDatabaseNames.bind(Dexie)
      let lookups = 0
      vi.spyOn(Dexie, "getDatabaseNames").mockImplementation((() => {
        // 1 回目は鍵を消すとき、2 回目は写しを確かめるとき
        if (++lookups === 2) isBack = true
        return actual()
      }) as typeof Dexie.getDatabaseNames)
      await cleanupUserDevice(A, { locks: null, discardUnsent: true, abortIf: () => isBack })
      vi.restoreAllMocks()
      expect(isBack).toBe(true)
      expect(await getUserDb(A).syncQueue.count()).toBe(4)
      expect(readPendingUserDbDeletion()).toEqual([])
    })

    it.each([false, true])("消せなければ、次の起動でもう一度知らせる（ロックを取れない: %s）", async (isHeld) => {
      await seedUnsent()
      localStorage.setItem("lastKnownUser", JSON.stringify({ id: A, name: "A", email: "a@example.com", verifiedAt: 0 }))
      vi.spyOn(console, "error").mockImplementation(() => {})
      const clear = vi.spyOn(IDBObjectStore.prototype, "clear").mockImplementation(() => {
        throw new DOMException("broken", "UnknownError")
      })
      await cleanupUserDevice(A, { locks: isHeld ? refusing : null, discardUnsent: true })
      clear.mockRestore()
      // 1 つのトランザクションなので、途中まで消えることもない
      expect(await getUserDb(A).syncQueue.count()).toBe(4)
      expect(await getUserDb(A).tags.count()).toBe(2)
      expect(readLastKnownUser()).toMatchObject({ id: A, verifiedAt: 0 })
      expect(readPendingUserDbDeletion()).toEqual([])
    })
  })

  it("写しがなければ、今までどおり消す", async () => {
    await seed()
    await getUserDb(A).keyStore.delete("resetCopy")
    await cleanupUserDevice(A, { locks: null })
    expect(await userDbExists(A)).toBe(false)
  })
})
