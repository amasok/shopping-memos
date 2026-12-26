import "fake-indexeddb/auto"
import Dexie from "dexie"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ShoppingMemosDB } from "@/lib/db"
import { deleteUserDb, getUserDb, userDbName } from "@/lib/db/userDb"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { generateAccountKey, generateDataKey, importAesKey } from "@/modules/e2ee/domain/crypto"
import { deviceKeys } from "@/modules/e2ee/infrastructure/deviceKeys"
import { PENDING_USER_DB_DELETION_KEY, cleanupUserDevice, retryPendingUserDbDeletion } from "../deviceCleanup"

/** ログアウトの後始末と鍵（#299 の 3.1） */
const A = "user-a"
const B = "user-b"

async function holdKey(userId: string) {
  const opened = { generation: 1, accountKey: generateAccountKey(), dataKey: await importAesKey(generateDataKey()) }
  await deviceKeys.hold(userId, opened, "persistent", keyVault.epoch(userId))
}

async function countKeys(userId: string) {
  const db = new ShoppingMemosDB(userDbName(userId))
  try {
    return await db.keyStore.count()
  } finally {
    db.close()
  }
}

function openBlockingConnection(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal("caches", { delete: vi.fn(async () => true) })
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  keyVault.clear()
  await deleteUserDb(A)
  await deleteUserDb(B)
})

describe("後始末と鍵の境界", () => {
  it("前の利用者の後始末は、今の利用者の PRF の値と鍵を開く途中の操作を捨てない", async () => {
    await getUserDb(A).meta.put({ key: "cursor", value: "c" })
    await holdKey(B)
    keyVault.addPendingPrf({ credentialId: "c1", output: new Uint8Array(32).fill(9) })
    const startedAt = keyVault.epoch(B)

    await cleanupUserDevice(A, { locks: null })

    expect(keyVault.epoch(B)).toBe(startedAt)
    expect(keyVault.getSnapshot().pendingPrfs[0]?.output[0]).toBe(9)
    expect(await countKeys(B)).toBe(1)
  })

  it("鍵を消している間に入り直したら、DB（送っていない変更）は残す", async () => {
    await getUserDb(A).meta.put({ key: "cursor", value: "c" })
    await holdKey(A)
    let calls = 0
    await cleanupUserDevice(A, { locks: null, abortIf: () => ++calls > 1 })
    expect(await Dexie.exists(userDbName(A))).toBe(true)
    expect(await getUserDb(A).meta.count()).toBe(1)
    expect(await countKeys(A)).toBe(0)
  })

  it("ロックを取れず、入り直してもいるときは、鍵を消さない", async () => {
    await holdKey(A)
    vi.spyOn(console, "error").mockImplementation(() => {})
    await cleanupUserDevice(A, { locks: { request: () => Promise.reject(new Error("x")) }, abortIf: () => true })
    expect(await countKeys(A)).toBe(1)
    expect(keyVault.getSnapshot().open?.userId).toBe(A)
  })

  it("次の起動の消し直しは、DB をまだ消せなくても鍵を空にする", async () => {
    await holdKey(A)
    keyVault.clear()
    const other = await openBlockingConnection(userDbName(A))
    localStorage.setItem(PENDING_USER_DB_DELETION_KEY, JSON.stringify([A]))

    await retryPendingUserDbDeletion(300)

    const left = await new Promise((resolve) => {
      const request = other.transaction("keyStore").objectStore("keyStore").count()
      request.onsuccess = () => resolve(request.result)
    })
    expect(left).toBe(0)
    other.close()
  })

  it("DB のない利用者の後始末と消し直しは、DB を作らない", async () => {
    const open = vi.spyOn(indexedDB, "open")
    await cleanupUserDevice(A, { locks: null })
    localStorage.setItem(PENDING_USER_DB_DELETION_KEY, JSON.stringify([B]))
    await retryPendingUserDbDeletion()
    expect(open.mock.calls.filter(([name]) => name === userDbName(A) || name === userDbName(B))).toEqual([])
    expect(await Dexie.exists(userDbName(A))).toBe(false)
  })
})
