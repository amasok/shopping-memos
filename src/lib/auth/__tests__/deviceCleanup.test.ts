import "fake-indexeddb/auto"
import Dexie from "dexie"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { deleteUserDb, getUserDb, userDbName } from "@/lib/db/userDb"
import { GUEST_DB_NAME, ShoppingMemosDB, type SyncQueueItem } from "@/lib/db"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { generateDataKey, importAesKey } from "@/modules/e2ee/domain/crypto"
import { deviceKeyStore } from "@/modules/e2ee/infrastructure/deviceKeyStore"
import { deviceKeys } from "@/modules/e2ee/infrastructure/deviceKeys"
import { readLastKnownUser, saveLastKnownUser } from "../lastKnownUser"
import {
  PENDING_USER_DB_DELETION_KEY,
  cleanupUserDevice,
  countQueue,
  forgetPendingUserDbDeletion,
  lockUserDevice,
  readPendingUserDbDeletion,
  retryPendingUserDbDeletion,
  syncLockName,
  UserDbTimeoutError,
  withinUserDbTimeout,
} from "../deviceCleanup"

/**
 * 端末の後始末（#62 O9 の D3。tasks 3.1）
 */

const A = "user-a"
const B = "user-b"

function op(id: string, status: SyncQueueItem["status"] = "pending"): SyncQueueItem {
  return {
    id,
    seq: 1,
    entity: "item",
    entityId: `e-${id}`,
    type: "create",
    clientTime: new Date().toISOString(),
    retryCount: 0,
    status,
  }
}

const deletedCaches: string[] = []

beforeEach(() => {
  localStorage.clear()
  deletedCaches.length = 0
  vi.stubGlobal("caches", {
    delete: vi.fn(async (name: string) => {
      deletedCaches.push(name)
      return true
    }),
  })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await deleteUserDb(A)
  await deleteUserDb(B)
})

/** versionchange に応じない接続（ほかのタブが開いたままの代わり） */
function openBlockingConnection(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

describe("cleanupUserDevice", () => {
  it("ユーザー DB・ランタイムキャッシュ・lastKnownUser を消し、フォントとプリキャッシュは消さない", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    saveLastKnownUser({ id: A, name: "A", email: "a@example.com" })

    await cleanupUserDevice(A, { locks: null })

    expect(await Dexie.exists(userDbName(A))).toBe(false)
    expect(deletedCaches.sort()).toEqual(["sm-v2-images", "sm-v2-pages", "sm-v2-rsc"])
    expect(readLastKnownUser()).toBeNull()
  })

  it("ゲスト DB とほかのユーザーの DB は残す", async () => {
    const guest = new ShoppingMemosDB(GUEST_DB_NAME)
    await guest.pendingMerge.put({ key: "k", userId: B } as never)
    await getUserDb(B).syncQueue.add(op("qb"))
    await getUserDb(A).syncQueue.add(op("qa"))

    await cleanupUserDevice(A, { locks: null })

    expect(await guest.pendingMerge.count()).toBe(1)
    expect(await getUserDb(B).syncQueue.count()).toBe(1)
    await guest.delete()
  })

  it("lastKnownUser が別のユーザーなら消さない", async () => {
    saveLastKnownUser({ id: B, name: "B", email: "b@example.com" })
    await cleanupUserDevice(A, { locks: null })
    expect(readLastKnownUser()?.id).toBe(B)
  })

  it("同期エンジンと同じ Web Lock を取ってから DB を消す", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    const order: string[] = []
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const locks = {
      request: vi.fn(async (name: string, callback: () => Promise<void>) => {
        order.push(`lock:${name}`)
        await held // 同期の途中（ロックを持っている）
        order.push("acquired")
        await callback()
        order.push("released")
      }),
    }

    const done = cleanupUserDevice(A, { locks })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(await Dexie.exists(userDbName(A))).toBe(true)
    release()
    await done

    expect(order).toEqual([`lock:${syncLockName(A)}`, "acquired", "released"])
    expect(syncLockName(A)).toBe("shopping-memos-sync-user-a")
    expect(await Dexie.exists(userDbName(A))).toBe(false)
  })

  it("ほかのタブが開いていて 3 秒で消せなければ pendingUserDbDeletion に残し、キャッシュと lastKnownUser は消す", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    getUserDb(A).close()
    const other = await openBlockingConnection(userDbName(A))
    saveLastKnownUser({ id: A, name: "A", email: "a@example.com" })

    await cleanupUserDevice(A, { locks: null, timeoutMs: 50 })

    expect(readPendingUserDbDeletion()).toEqual([A])
    expect(deletedCaches).toHaveLength(3)
    expect(readLastKnownUser()).toBeNull()
    other.close()
  })

  describe("暗号化の鍵（#299）", () => {
    async function holdKey(userId: string) {
      const dataKey = await importAesKey(generateDataKey())
      const opened = { generation: 1, accountKey: new Uint8Array(32).fill(3), dataKey }
      await deviceKeys.hold(userId, opened, "persistent", keyVault.epoch(userId))
    }
    /** 画面の接続とは別に、鍵の残りを数える */
    async function countKeys(userId: string) {
      const db = new ShoppingMemosDB(userDbName(userId))
      try {
        return await db.keyStore.count()
      } finally {
        db.close()
      }
    }
    afterEach(() => keyVault.clear())

    it("ログアウトすると鍵も消える", async () => {
      await holdKey(A)
      expect(await getUserDb(A).keyStore.count()).toBe(1)

      await cleanupUserDevice(A, { locks: null })

      expect(await Dexie.exists(userDbName(A))).toBe(false)
      expect(keyVault.getSnapshot().open).toBeNull()
    })

    it("ログアウトでユーザーの DB を消せなくても鍵は消える", async () => {
      await holdKey(A)
      const other = await openBlockingConnection(userDbName(A))

      await cleanupUserDevice(A, { locks: null, timeoutMs: 300 })

      expect(readPendingUserDbDeletion()).toEqual([A])
      expect(keyVault.getSnapshot().open).toBeNull()
      const store = other.transaction("keyStore").objectStore("keyStore")
      const left = await new Promise((resolve) => {
        const request = store.count()
        request.onsuccess = () => resolve(request.result)
      })
      expect(left).toBe(0)
      other.close()
    })

    it("ロックを取れず DB を消せないときも、鍵は消す", async () => {
      await holdKey(A)
      vi.spyOn(console, "error").mockImplementation(() => {})
      await cleanupUserDevice(A, { locks: { request: () => Promise.reject(new Error("x")) } })
      expect(await Dexie.exists(userDbName(A))).toBe(true)
      expect(await countKeys(A)).toBe(0)
      expect(keyVault.getSnapshot().open).toBeNull()
    })

    it("未送信の変更を残してセッションが切れたら、鍵だけを消し、変更と包みの写しは残す", async () => {
      await holdKey(A)
      const startedAt = keyVault.epoch(A)
      await getUserDb(A).syncQueue.add(op("q1"))
      await deviceKeyStore.writeKeySet(A, 1, { generation: 1, wraps: [], encryptionStarted: true })

      await lockUserDevice(A)

      expect(keyVault.getSnapshot().open).toBeNull()
      expect(await deviceKeyStore.read(A)).toBeNull()
      expect(await getUserDb(A).syncQueue.count()).toBe(1)
      expect(await deviceKeyStore.readKeySet(A)).toMatchObject({ encryptionStarted: true })
      // 開いている途中だった解除も、鍵を置けない
      expect(keyVault.epoch(A)).not.toBe(startedAt)
    })

    it("前のユーザーの後始末では、今のユーザーの鍵を捨てない", async () => {
      await getUserDb(A).syncQueue.add(op("q1"))
      await holdKey(B)
      await cleanupUserDevice(A, { locks: null })
      expect(keyVault.getSnapshot().open?.userId).toBe(B)
      expect(await countKeys(B)).toBe(1)
    })

    it("後始末をやめたとき（入り直したとき）は、鍵を消さない", async () => {
      await holdKey(A)
      await cleanupUserDevice(A, { locks: null, abortIf: () => true })
      expect(await countKeys(A)).toBe(1)
      expect(keyVault.getSnapshot().open?.userId).toBe(A)
    })
  })

  it("形の合わない ID では DB に触れない", async () => {
    await cleanupUserDevice("../x", { locks: null })
    expect(readPendingUserDbDeletion()).toEqual([])
    expect(deletedCaches).toHaveLength(3)
  })

  it("Cache Storage がなくても後始末を続ける", async () => {
    vi.unstubAllGlobals()
    vi.stubGlobal("caches", undefined)
    await getUserDb(A).syncQueue.add(op("q1"))
    await cleanupUserDevice(A, { locks: null })
    expect(await Dexie.exists(userDbName(A))).toBe(false)
  })
})

describe("retryPendingUserDbDeletion", () => {
  it("消せなかったユーザー DB を次の起動で消し直す", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    localStorage.setItem(PENDING_USER_DB_DELETION_KEY, JSON.stringify([A]))

    await retryPendingUserDbDeletion()

    expect(await Dexie.exists(userDbName(A))).toBe(false)
    expect(readPendingUserDbDeletion()).toEqual([])
  })

  it("lastKnownUser が別のユーザーでも、記録の ID の DB を消し直す", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    saveLastKnownUser({ id: B, name: "B", email: "b@example.com" })
    localStorage.setItem(PENDING_USER_DB_DELETION_KEY, JSON.stringify([A]))

    await retryPendingUserDbDeletion()

    expect(await Dexie.exists(userDbName(A))).toBe(false)
    expect(readPendingUserDbDeletion()).toEqual([])
  })

  it("再ログインしたユーザー（lastKnownUser）の DB は消し直さない", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    saveLastKnownUser({ id: A, name: "A", email: "a@example.com" })
    localStorage.setItem(PENDING_USER_DB_DELETION_KEY, JSON.stringify([A]))

    await retryPendingUserDbDeletion()

    expect(await getUserDb(A).syncQueue.count()).toBe(1)
    expect(readPendingUserDbDeletion()).toEqual([A])
    forgetPendingUserDbDeletion(A)
    expect(readPendingUserDbDeletion()).toEqual([])
  })

  it("まだ消せなければ記録に残す", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    getUserDb(A).close()
    const other = await openBlockingConnection(userDbName(A))
    localStorage.setItem(PENDING_USER_DB_DELETION_KEY, JSON.stringify([A]))

    await retryPendingUserDbDeletion(50)

    expect(readPendingUserDbDeletion()).toEqual([A])
    other.close()
  })

  it("形の合わない記録は捨てる", () => {
    localStorage.setItem(PENDING_USER_DB_DELETION_KEY, JSON.stringify(["../x", A, A, 3]))
    expect(readPendingUserDbDeletion()).toEqual([A])
    localStorage.setItem(PENDING_USER_DB_DELETION_KEY, "{broken")
    expect(readPendingUserDbDeletion()).toEqual([])
  })
})

describe("countQueue", () => {
  it("pending・inflight・failed を全部数える", async () => {
    await getUserDb(A).syncQueue.bulkAdd([op("q1"), op("q2", "inflight"), op("q3", "failed")])
    expect(await countQueue(A)).toBe(3)
  })

  it("DB が無ければ作らずに 0", async () => {
    expect(await countQueue(B)).toBe(0)
    expect(await Dexie.exists(userDbName(B))).toBe(false)
  })

  it("DB を開けないまま期限を過ぎたら、0 とせずに UserDbTimeoutError にする", async () => {
    // ほかのページが開いたままの DB に、削除の要求が残っている
    const stuck = await openBlockingConnection(userDbName(A))
    indexedDB.deleteDatabase(userDbName(A))

    await expect(countQueue(A, 50)).rejects.toBeInstanceOf(UserDbTimeoutError)
    stuck.close()
  })
})

describe("withinUserDbTimeout", () => {
  it("期限の中なら結果も失敗もそのまま返す", async () => {
    await expect(withinUserDbTimeout(Promise.resolve(3), 50)).resolves.toBe(3)
    await expect(withinUserDbTimeout(Promise.reject(new Error("idb")), 50)).rejects.toThrow("idb")
  })

  it("既定では 5 秒で UserDbTimeoutError にする", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const settled = vi.fn()
      const waiting = withinUserDbTimeout(new Promise(() => {})).catch(settled)
      await vi.advanceTimersByTimeAsync(4_999)
      expect(settled).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await waiting
      expect(settled).toHaveBeenCalledWith(expect.any(UserDbTimeoutError))
    } finally {
      vi.useRealTimers()
    }
  })
})
