import "fake-indexeddb/auto"
import Dexie from "dexie"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { deleteUserDb, getUserDb, userDbName } from "@/lib/db/userDb"
import type { SyncQueueItem } from "@/lib/db"
import type { LockManagerLike } from "@/lib/db/syncLock"
import { saveLastKnownUser, readLastKnownUser, LAST_KNOWN_USER_KEY } from "../lastKnownUser"
import {
  PENDING_USER_DB_DELETION_KEY,
  addPendingUserDbDeletion,
  cleanupUserDevice,
  countQueue,
  readPendingUserDbDeletion,
  retryPendingUserDbDeletion,
  userDbExists,
} from "../deviceCleanup"
import { clearRuntimeCaches } from "@/lib/sw/clearRuntimeCaches"

/**
 * 端末の後始末を壊しにいくテスト（#62 O9 段階 3）。二重実行・壊れた記録・Web Lock の待ち・改ざん
 */
const A = "user-a"
const B = "user-b"

function op(id: string): SyncQueueItem {
  return { id, seq: 1, entity: "item", entityId: `e-${id}`, type: "create", clientTime: new Date().toISOString(), retryCount: 0, status: "pending" }
}

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal("caches", { delete: vi.fn(async () => true) })
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await deleteUserDb(A)
  await deleteUserDb(B)
})

function openBlockingConnection(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

describe("後始末の二重実行", () => {
  it("同じユーザーの後始末を同時に 2 回流しても、例外にならず DB は消え、記録は残らない", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    saveLastKnownUser({ id: A, name: "A", email: "a@example.com" })
    await expect(Promise.all([cleanupUserDevice(A, { locks: null }), cleanupUserDevice(A, { locks: null })])).resolves.toBeDefined()
    expect(await Dexie.exists(userDbName(A))).toBe(false)
    expect(readPendingUserDbDeletion()).toEqual([])
    expect(readLastKnownUser()).toBeNull()
  })

  it("消した直後にもう一度流しても、空の DB を作り直さない", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    await cleanupUserDevice(A, { locks: null })
    await cleanupUserDevice(A, { locks: null })
    expect(await Dexie.exists(userDbName(A))).toBe(false)
  })

  it("Web Lock を持っているあいだは 2 つの後始末が順に流れる（重ならない）", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    let active = 0
    let maxActive = 0
    let chain: Promise<unknown> = Promise.resolve()
    const locks = {
      request: (_name: string, _options: object, cb: (lock: unknown) => Promise<void>) => {
        const run = chain.then(async () => {
          active++
          maxActive = Math.max(maxActive, active)
          await cb({})
          active--
        })
        chain = run.catch(() => {})
        return run
      },
    }
    await Promise.all([cleanupUserDevice(A, { locks }), cleanupUserDevice(A, { locks })])
    expect(maxActive).toBe(1)
    expect(await Dexie.exists(userDbName(A))).toBe(false)
  })
})

describe("Web Lock の待ち・失敗", () => {
  it("ロックを取れるまで、キャッシュも lastKnownUser も消さない", async () => {
    saveLastKnownUser({ id: A, name: "A", email: "a@example.com" })
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    const locks = { request: async (_n: string, _o: object, cb: (lock: unknown) => Promise<void>) => { await held; await cb({}) } }
    const done = cleanupUserDevice(A, { locks })
    // ロックを使わない、後から始めた同じ後始末が終わるまで待つ（ロックの前に消していれば、先に消えている）
    await cleanupUserDevice(B, { locks: null })
    expect(readLastKnownUser()?.id).toBe(A)
    // 消したキャッシュは、B の後始末の分（3 つ）だけ
    expect(globalThis.caches.delete).toHaveBeenCalledTimes(3)
    release()
    await done
    expect(readLastKnownUser()).toBeNull()
  })

  it("ロックの取得が失敗しても、ユーザー DB の消去を pendingUserDbDeletion に残して次の起動に回す", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    const locks = { request: async () => { throw new Error("lock denied") } }
    await cleanupUserDevice(A, { locks }).catch(() => {})
    // 例外にしても、握りつぶしてもよいが、DB が残るなら次の起動で消せる記録が要る
    if (await Dexie.exists(userDbName(A))) {
      expect(readPendingUserDbDeletion()).toContain(A)
    }
  })

  it.each([
    ["後始末", (locks: LockManagerLike) => cleanupUserDevice(A, { locks })],
    [
      "次の起動での消去",
      async (locks: LockManagerLike) => {
        await getUserDb(A).open()
        addPendingUserDbDeletion(A)
        await retryPendingUserDbDeletion(200, locks)
      },
    ],
  ])("%sでロックの取得が失敗したら、エラーの種類だけをログに出す（オブジェクトも params も出さない。#313）", async (_label, run) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    const cause = Object.assign(new Error("Failed query: secret-value"), { name: "DrizzleQueryError", params: ["secret-value"] })
    await run({ request: () => Promise.reject(cause) })
    const lines = log.mock.calls.filter(([first]) => String(first).startsWith("Failed to lock the user DB"))
    expect(lines).toEqual([[expect.stringMatching(/: DrizzleQueryError$/)]])
  })
})

describe("pendingUserDbDeletion の壊れた値・大きな値", () => {
  it.each([
    ["JSON でない", "not json{"],
    ["オブジェクト", '{"a":1}'],
    ["文字列", '"user-a"'],
    ["数値", "42"],
    ["null", "null"],
    ["空文字", ""],
    ["数値や null の配列", "[1,null,true,{},[]]"],
    ["パスのような ID", '["../x","a/b","a.b","a b","\\u0000"]'],
  ])("%s は空として読み、後始末も再試行も例外にならない", async (_l, raw) => {
    localStorage.setItem(PENDING_USER_DB_DELETION_KEY, raw)
    expect(readPendingUserDbDeletion()).toEqual([])
    await expect(retryPendingUserDbDeletion(50)).resolves.toBeUndefined()
    await expect(cleanupUserDevice(A, { locks: null })).resolves.toBeUndefined()
  })

  it("形の合う ID と合わない ID が混じっていたら、合うものだけを残す", () => {
    localStorage.setItem(PENDING_USER_DB_DELETION_KEY, JSON.stringify([A, "../x", B, A, 3]))
    expect(readPendingUserDbDeletion()).toEqual([A, B])
  })

  it("1000 件の記録でも 20 件までしか読まず、再試行は 20 件分だけ回る", async () => {
    const ids = Array.from({ length: 1000 }, (_, i) => `u${i}`)
    localStorage.setItem(PENDING_USER_DB_DELETION_KEY, JSON.stringify(ids))
    expect(readPendingUserDbDeletion()).toHaveLength(20)
    await retryPendingUserDbDeletion(50)
    expect(readPendingUserDbDeletion()).toEqual([])
  })

  it("数 MB の値でも例外にならずに空か 20 件以内で読む", () => {
    localStorage.setItem(PENDING_USER_DB_DELETION_KEY, JSON.stringify(["a".repeat(3_000_000)]))
    expect(readPendingUserDbDeletion()).toEqual([])
    localStorage.setItem(PENDING_USER_DB_DELETION_KEY, "[" + '"a",'.repeat(200_000) + '"b"]')
    expect(readPendingUserDbDeletion().length).toBeLessThanOrEqual(20)
  })

  it("記録が 20 件で埋まっていても、新しく消せなかった ID を落とさない", () => {
    const ids = Array.from({ length: 20 }, (_, i) => `u${i}`)
    localStorage.setItem(PENDING_USER_DB_DELETION_KEY, JSON.stringify(ids))
    addPendingUserDbDeletion(A)
    expect(readPendingUserDbDeletion()).toContain(A)
  })

  it("localStorage が書けなくても（容量超過）後始末は例外にならない", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    getUserDb(A).close()
    const other = await openBlockingConnection(userDbName(A))
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError")
    })
    await expect(cleanupUserDevice(A, { locks: null, timeoutMs: 30 })).resolves.toBeUndefined()
    other.close()
  })
})

describe("lastKnownUser の改ざんと後始末・再試行", () => {
  it("パスのような lastKnownUser の ID があっても、再試行はその ID に触れず、記録の ID を消す", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    localStorage.setItem(PENDING_USER_DB_DELETION_KEY, JSON.stringify([A]))
    localStorage.setItem(LAST_KNOWN_USER_KEY, JSON.stringify({ id: "../" + A, name: "x", email: "x", verifiedAt: Date.now() }))
    await retryPendingUserDbDeletion(100)
    expect(await Dexie.exists(userDbName(A))).toBe(false)
  })

  it("lastKnownUser を別の ID に書き換えても、後始末は自分の ID のユーザー DB だけを消す", async () => {
    await getUserDb(A).syncQueue.add(op("qa"))
    await getUserDb(B).syncQueue.add(op("qb"))
    saveLastKnownUser({ id: B, name: "B", email: "b@example.com" })
    await cleanupUserDevice(A, { locks: null })
    expect(await Dexie.exists(userDbName(A))).toBe(false)
    expect(await Dexie.exists(userDbName(B))).toBe(true)
    expect(readLastKnownUser()?.id).toBe(B)
  })

  it("lastKnownUser が壊れた JSON でも後始末は壊れた値を消して終わる", async () => {
    localStorage.setItem(LAST_KNOWN_USER_KEY, "{broken")
    await expect(cleanupUserDevice(A, { locks: null })).resolves.toBeUndefined()
    expect(localStorage.getItem(LAST_KNOWN_USER_KEY)).toBeNull()
  })

  it("ほかのタブが閉じないあいだ再試行は記録を残し、閉じたあとの再試行で消える", async () => {
    await getUserDb(A).syncQueue.add(op("q1"))
    getUserDb(A).close()
    const other = await openBlockingConnection(userDbName(A))
    addPendingUserDbDeletion(A)
    await retryPendingUserDbDeletion(30)
    expect(readPendingUserDbDeletion()).toEqual([A])
    other.close()
    await retryPendingUserDbDeletion(500)
    expect(readPendingUserDbDeletion()).toEqual([])
    expect(await Dexie.exists(userDbName(A))).toBe(false)
  })
})

describe("countQueue・userDbExists の入力", () => {
  it.each(["../x", "", "a b", "a".repeat(65), "a\n"])("形の合わない ID（%j）は DB を作らず 0・false", async (id) => {
    expect(await countQueue(id)).toBe(0)
    expect(await userDbExists(id)).toBe(false)
  })

  it("IndexedDB がなくても 0 で、例外にならない", async () => {
    vi.stubGlobal("indexedDB", undefined)
    expect(await countQueue(A)).toBe(0)
  })

  it("DB がないユーザーを数えても DB を作らない（何度でも）", async () => {
    await countQueue(A)
    await countQueue(A)
    expect(await Dexie.exists(userDbName(A))).toBe(false)
  })
})

describe("clearRuntimeCaches", () => {
  it("1 つの削除が失敗しても、残りを消して例外にならない", async () => {
    const calls: string[] = []
    vi.stubGlobal("caches", {
      delete: vi.fn(async (name: string) => {
        calls.push(name)
        if (name.endsWith("pages")) throw new Error("boom")
        return true
      }),
    })
    await expect(clearRuntimeCaches()).resolves.toBeUndefined()
    expect(calls.sort()).toEqual(["sm-v3-images", "sm-v3-pages", "sm-v3-rsc"])
  })
})
