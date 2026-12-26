import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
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

  it("写しがなければ、今までどおり消す", async () => {
    await seed()
    await getUserDb(A).keyStore.delete("resetCopy")
    await cleanupUserDevice(A, { locks: null })
    expect(await userDbExists(A)).toBe(false)
  })
})
