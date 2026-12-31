import "fake-indexeddb/auto"
import Dexie from "dexie"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { deleteUserDb, getUserDb, userDbName } from "@/lib/db/userDb"
import { GUEST_DB_NAME, ShoppingMemosDB, type SyncQueueItem } from "@/lib/db"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { generateAccountKey, generateDataKey, importAesKey } from "@/modules/e2ee/domain/crypto"
import { deviceKeyStore } from "@/modules/e2ee/infrastructure/deviceKeyStore"
import { deviceKeys } from "@/modules/e2ee/infrastructure/deviceKeys"
import { FakeLocks } from "@/test/fakeLocks"
import { readLastKnownUser, saveLastKnownUser } from "../lastKnownUser"
import {
  PENDING_USER_DB_DELETION_KEY,
  PENDING_USER_DB_DELETION_RECHECK_KEY,
  cleanupUserDevice,
  countQueue,
  forgetPendingUserDbDeletion,
  lockUserDevice,
  readPendingUserDbDeletion,
  retryPendingUserDbDeletion,
  sweepUnrecordedUserDbs,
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
    expect(deletedCaches.sort()).toEqual(["sm-v3-images", "sm-v3-pages", "sm-v3-rsc"])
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
      request: vi.fn(async (name: string, _options: object, callback: (lock: unknown) => Promise<void>) => {
        order.push(`lock:${name}`)
        await held // 同期の途中（ロックを持っている）
        order.push("acquired")
        await callback({})
        order.push("released")
      }),
    }

    await getUserDb(B).syncQueue.add(op("qb"))
    const done = cleanupUserDevice(A, { locks })
    // ロックを使わない、後から始めた同じ後始末が終わるまで待つ（ロックの前に消していれば、先に消えている）
    await cleanupUserDevice(B, { locks: null })
    expect(await Dexie.exists(userDbName(B))).toBe(false)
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
      const opened = { generation: 1, accountKey: generateAccountKey(), dataKey }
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

describe("sweepUnrecordedUserDbs（#311）", () => {
  let locks: FakeLocks
  const exists = async (name: string) => (await Dexie.getDatabaseNames()).includes(name)
  const addTag = (id: string) => getUserDb(id).tags.add({ id: "t", name: "野菜", createdAt: new Date(), updatedAt: new Date() })
  const sweep = (currentUserId: string | null, abortIf = () => false) =>
    sweepUnrecordedUserDbs(currentUserId, { abortIf, locks, timeoutMs: 200 })

  beforeEach(() => {
    locks = new FakeLocks()
  })

  it("どの記録にも載っていないユーザーの DB は、未送信の変更がなければ消す", async () => {
    await addTag(A)
    saveLastKnownUser({ id: B, name: "B", email: "b@example.com" })
    await sweep(B)
    expect(await exists(userDbName(A))).toBe(false)
    // 前の人の画面のキャッシュも残さない
    expect(deletedCaches).toHaveLength(3)
  })

  it("消すものがなければ、画面のキャッシュは残す", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    await sweep(null)
    expect(deletedCaches).toEqual([])
  })

  it.each([
    ["ほかのタブが利用者を切り替えている間（前の利用者が消す記録にある）は", B, B, [B]],
    ["ほかのタブで別の利用者に切り替わっていたら", B, "user-c", []],
    ["セッションがないと見たあとに、ほかのタブでログインしていたら", null, B, []],
  ])("%s、新しい利用者の DB かもしれないので消さない", async (_label, current, known, pending) => {
    await addTag(A)
    saveLastKnownUser({ id: known, name: "x", email: "x@example.com" })
    localStorage.setItem(PENDING_USER_DB_DELETION_KEY, JSON.stringify(pending))
    await sweep(current)
    expect(await getUserDb(A).tags.count()).toBe(1)
  })

  it("鍵を消している間にほかのタブが積んだ変更は消さない", async () => {
    await addTag(A)
    const clear = deviceKeyStore.clear.bind(deviceKeyStore)
    const spy = vi.spyOn(deviceKeyStore, "clear").mockImplementation(async (id) => {
      await clear(id)
      await getUserDb(A).syncQueue.add(op("q1"))
    })
    await sweep(null)
    spy.mockRestore()
    expect(await getUserDb(A).syncQueue.count()).toBe(1)
  })

  it.each(["pending", "inflight", "failed", "waitingForKey"] as const)(
    "%s の変更が残っていれば、DB も鍵も残す",
    async (status) => {
      await getUserDb(A).syncQueue.add(op("q1", status))
      await deviceKeyStore.write(A, { generation: 1, method: "prf", dataKey: await importAesKey(generateDataKey()), lastUsedAt: Date.now() })
      await sweep(null)
      expect(await getUserDb(A).syncQueue.count()).toBe(1)
      expect(await deviceKeyStore.read(A)).not.toBeNull()
    }
  )

  it("作り直しの写しがあれば残す", async () => {
    await getUserDb(A).keyStore.put({ id: "resetCopy" } as never)
    await sweep(null)
    expect(await exists(userDbName(A))).toBe(true)
  })

  it("今のユーザーと消す記録のユーザーの DB と、ゲスト DB には触れない", async () => {
    const guest = new ShoppingMemosDB(GUEST_DB_NAME)
    await guest.open()
    for (const id of [A, B]) await addTag(id)
    saveLastKnownUser({ id: A, name: "A", email: "a@example.com" })
    localStorage.setItem(PENDING_USER_DB_DELETION_KEY, JSON.stringify([B]))
    await sweep(A)
    for (const id of [A, B]) expect(await getUserDb(id).tags.count()).toBe(1)
    expect(await exists(GUEST_DB_NAME)).toBe(true)
    guest.close()
  })

  it("ほかのページが同期のロックを持っていれば、待たずに残す", async () => {
    await addTag(A)
    locks.hold(syncLockName(A))
    await sweep(null)
    expect(await getUserDb(A).tags.count()).toBe(1)
  })

  it("Web Locks がなければ、ほかのページが使っているかわからないので残す", async () => {
    await addTag(A)
    await sweepUnrecordedUserDbs(null, { locks: null })
    expect(await getUserDb(A).tags.count()).toBe(1)
  })

  it("やめる合図が出ていれば消さない", async () => {
    await addTag(A)
    await sweep(null, () => true)
    expect(await getUserDb(A).tags.count()).toBe(1)
  })

  it("確かめている間に、ほかのタブでそのユーザーがログインしたら消さない", async () => {
    await addTag(A)
    const request = locks.request.bind(locks)
    vi.spyOn(locks, "request").mockImplementation((name, options, callback) => {
      saveLastKnownUser({ id: A, name: "A", email: "a@example.com" })
      return request(name, options, callback)
    })
    await sweep(null)
    expect(await getUserDb(A).tags.count()).toBe(1)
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

describe("後始末で同期のロックを取れないとき（#354）", () => {
  const user = (id: string) => ({ id, name: id, email: `${id}@example.com` })
  const storeKey = async (id: string) =>
    deviceKeyStore.write(id, {
      generation: 1,
      method: "prf",
      dataKey: await importAesKey(generateDataKey()),
      lastUsedAt: Date.now(),
    })
  const readRecheck = () => JSON.parse(localStorage.getItem(PENDING_USER_DB_DELETION_RECHECK_KEY) ?? "[]")
  const record = (...ids: string[]) => localStorage.setItem(PENDING_USER_DB_DELETION_KEY, JSON.stringify(ids))
  const markRecheck = (...ids: string[]) =>
    localStorage.setItem(PENDING_USER_DB_DELETION_RECHECK_KEY, JSON.stringify(ids))
  let locks: FakeLocks

  beforeEach(() => {
    locks = new FakeLocks()
    vi.spyOn(console, "error").mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("ロックを取れなくてもログアウトが終わり DB は残る", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    await storeKey(A)
    saveLastKnownUser(user(A))
    const release = locks.hold(syncLockName(A))
    const request = vi.spyOn(locks, "request")

    await cleanupUserDevice(A, { locks, timeoutMs: 50 })
    release()
    // 諦めたロックの要求が、後から取れて消し始めていれば、それが終わるまで待つ
    expect(request).toHaveBeenCalledTimes(1)
    await Promise.allSettled(request.mock.results.map((result) => result.value))

    expect(await getUserDb(A).syncQueue.count()).toBe(1)
    expect(readPendingUserDbDeletion()).toEqual([A])
    expect(readRecheck()).toEqual([])
    expect(await deviceKeyStore.read(A)).toBeNull()
    expect(deletedCaches).toHaveLength(3)
    expect(readLastKnownUser()).toBeNull()
  })

  it("既定では 3 秒でロックを諦める", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      locks.hold(syncLockName(A))
      const done = vi.fn()
      const cleaning = cleanupUserDevice(A, { locks }).then(done)
      await vi.advanceTimersByTimeAsync(2_999)
      expect(readPendingUserDbDeletion()).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      await cleaning
      expect(readPendingUserDbDeletion()).toEqual([A])
    } finally {
      vi.useRealTimers()
    }
  })

  it("待つ間に入り直していたら、鍵も DB も消さず、記録にも入れない", async () => {
    await storeKey(A)
    saveLastKnownUser(user(A))
    locks.hold(syncLockName(A))
    await cleanupUserDevice(A, { locks, timeoutMs: 50, abortIf: () => true })
    expect(await deviceKeyStore.read(A)).not.toBeNull()
    expect(readPendingUserDbDeletion()).toEqual([])
    expect(readLastKnownUser()?.id).toBe(A)
    expect(deletedCaches).toEqual([])
  })

  it("期限の後、鍵を捨てている間に入り直したら、記録に入れず lastKnownUser も残す", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    saveLastKnownUser(user(A))
    locks.hold(syncLockName(A))
    let calls = 0
    await cleanupUserDevice(A, { locks, timeoutMs: 50, abortIf: () => ++calls > 1 })
    expect(readPendingUserDbDeletion()).toEqual([])
    expect(readLastKnownUser()?.id).toBe(A)
    expect(await getUserDb(A).syncQueue.count()).toBe(1)
  })

  it("写しを確かめている間に入り直したら、DB を消さない", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    let calls = 0
    await cleanupUserDevice(A, { locks, abortIf: () => ++calls > 2 })
    expect(await getUserDb(A).syncQueue.count()).toBe(1)
    expect(readPendingUserDbDeletion()).toEqual([])
  })

  it("ロックを取られている間は消し直さない", async () => {
    await getUserDb(A).tags.add({ id: "t", name: "野菜", createdAt: new Date(), updatedAt: new Date() })
    record(A)
    const release = locks.hold(syncLockName(A))

    await retryPendingUserDbDeletion(50, locks)
    expect(locks.requests).toEqual([{ name: syncLockName(A), options: { ifAvailable: true } }])
    expect(await Dexie.exists(userDbName(A))).toBe(true)
    expect(readPendingUserDbDeletion()).toEqual([A])

    release()
    await retryPendingUserDbDeletion(50, locks)
    expect(await Dexie.exists(userDbName(A))).toBe(false)
    expect(readPendingUserDbDeletion()).toEqual([])
  })

  it("ログアウトの後にほかのタブが積んだ変更は消し直しで消さない", async () => {
    await getUserDb(A).tags.add({ id: "t", name: "野菜", createdAt: new Date(), updatedAt: new Date() })
    saveLastKnownUser(user(A))
    const release = locks.hold(syncLockName(A))
    await cleanupUserDevice(A, { locks, timeoutMs: 50, ifLeft: "recount" })
    expect(readRecheck()).toEqual([A])

    await getUserDb(A).syncQueue.add(op("q1"))
    release()
    await retryPendingUserDbDeletion(200, locks)
    expect(await getUserDb(A).syncQueue.count()).toBe(1)
    expect(readPendingUserDbDeletion()).toEqual([A])
    expect(readRecheck()).toEqual([A])

    // 送られて 0 件になれば消え、印も外れる
    await getUserDb(A).syncQueue.clear()
    await retryPendingUserDbDeletion(200, locks)
    expect(await Dexie.exists(userDbName(A))).toBe(false)
    expect(readPendingUserDbDeletion()).toEqual([])
    expect(localStorage.getItem(PENDING_USER_DB_DELETION_RECHECK_KEY)).toBeNull()
  })

  it("数え直しで件数を数えられなければ、DB と記録を残す", async () => {
    const stuck = await openBlockingConnection(userDbName(A))
    indexedDB.deleteDatabase(userDbName(A))
    record(A)
    markRecheck(A)
    await retryPendingUserDbDeletion(50, locks)
    expect(readPendingUserDbDeletion()).toEqual([A])
    expect(readRecheck()).toEqual([A])
    stuck.close()
  })

  it("数え直す印を書けなければ、消す記録も残さない（数えずに消さないため）", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    locks.hold(syncLockName(A))
    const original = Storage.prototype.setItem
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === PENDING_USER_DB_DELETION_RECHECK_KEY) throw new DOMException("full", "QuotaExceededError")
      original.call(this, key, value)
    })
    await cleanupUserDevice(A, { locks, timeoutMs: 50, ifLeft: "recount" })
    expect(readPendingUserDbDeletion()).toEqual([])
  })

  it("破棄したログアウトの消し直しは変更があっても消す", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    // 別のタブの、破棄を選ばなかったログアウトの印が残っていても、破棄を優先する
    record(A)
    markRecheck(A)
    const release = locks.hold(syncLockName(A))
    await cleanupUserDevice(A, { locks, timeoutMs: 50 })
    release()
    await retryPendingUserDbDeletion(200, locks)
    expect(await Dexie.exists(userDbName(A))).toBe(false)
    expect(readPendingUserDbDeletion()).toEqual([])
  })

  it("記録から外すと、数え直す印も外れる", () => {
    record(A, B)
    markRecheck(A, B)
    forgetPendingUserDbDeletion(A)
    expect(readPendingUserDbDeletion()).toEqual([B])
    expect(readRecheck()).toEqual([B])
  })

  it("消し直しの途中で入り直したユーザーの鍵と DB は消さない", async () => {
    await getUserDb(A).syncQueue.add(op("qa"))
    await storeKey(A)
    record(B, A)
    // B の番（ロックの中）で、A が入り直す
    const request = locks.request.bind(locks)
    locks.request = (name, options, callback) =>
      request(name, options, async (lock) => {
        if (name === syncLockName(B)) {
          saveLastKnownUser(user(A))
          forgetPendingUserDbDeletion(A)
        }
        await callback(lock)
      })
    await retryPendingUserDbDeletion(200, locks)
    expect(await deviceKeyStore.read(A)).not.toBeNull()
    expect(await getUserDb(A).syncQueue.count()).toBe(1)
  })

  it("自分の番のロックを取る間に入り直したユーザーの鍵と DB も消さない", async () => {
    await getUserDb(A).syncQueue.add(op("qa"))
    await storeKey(A)
    record(A)
    const request = locks.request.bind(locks)
    locks.request = (name, options, callback) => {
      forgetPendingUserDbDeletion(A)
      return request(name, options, callback)
    }
    await retryPendingUserDbDeletion(200, locks)
    expect(await deviceKeyStore.read(A)).not.toBeNull()
    expect(await getUserDb(A).syncQueue.count()).toBe(1)
  })

  it("鍵を捨てた後に入り直したユーザーの DB は消さない", async () => {
    await getUserDb(A).syncQueue.add(op("qa"))
    record(A)
    const clear = deviceKeyStore.clear
    vi.spyOn(deviceKeyStore, "clear").mockImplementation(async (id) => {
      await clear(id)
      saveLastKnownUser(user(A))
    })
    await retryPendingUserDbDeletion(200, locks)
    expect(await getUserDb(A).syncQueue.count()).toBe(1)
  })

  it("セッション切れの後始末でロックを取れなければ、記録に入れず、lastKnownUser を offline に使わない形で残す", async () => {
    await getUserDb(A).tags.add({ id: "t", name: "野菜", createdAt: new Date(), updatedAt: new Date() })
    await storeKey(A)
    await deviceKeyStore.writeKeySet(A, 1, { generation: 1, wraps: [], encryptionStarted: true })
    saveLastKnownUser(user(A))
    locks.hold(syncLockName(A))

    await cleanupUserDevice(A, { locks, timeoutMs: 50, ifLeft: "sessionEnded" })

    expect(readPendingUserDbDeletion()).toEqual([])
    expect(readLastKnownUser()).toMatchObject({ id: A, verifiedAt: 0 })
    expect(await deviceKeyStore.read(A)).toBeNull()
    expect(await deviceKeyStore.readKeySet(A)).toMatchObject({ encryptionStarted: true })
    expect(await getUserDb(A).tags.count()).toBe(1)
    expect(deletedCaches).toHaveLength(3)
  })
})

describe("countQueue", () => {
  it("pending・inflight・failed と、グループの鍵待ちを全部数える", async () => {
    const queue = [op("q1"), op("q2", "inflight"), op("q3", "failed"), op("q4", "waitingForKey")]
    await getUserDb(A).syncQueue.bulkAdd(queue.map((item, seq) => ({ ...item, seq })))
    expect(await countQueue(A)).toBe(4)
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
