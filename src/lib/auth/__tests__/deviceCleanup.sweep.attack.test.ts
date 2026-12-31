import "fake-indexeddb/auto"
import Dexie from "dexie"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { deleteUserDb, getUserDb, userDbName } from "@/lib/db/userDb"
import { syncLockName } from "@/lib/db/syncLock"
import { deviceKeyStore } from "@/modules/e2ee/infrastructure/deviceKeyStore"
import { generateDataKey, importAesKey } from "@/modules/e2ee/domain/crypto"
import { FakeLocks } from "@/test/fakeLocks"
import { saveLastKnownUser } from "../lastKnownUser"
import { PENDING_USER_DB_DELETION_KEY, sweepUnrecordedUserDbs } from "../deviceCleanup"

/**
 * どの記録にもないユーザー DB の片付け（#311）を壊しにいくテスト
 */

// 名前順で A が先に処理される（A で失敗しても B に進むことを見る）
const A = "sweep-a"
const B = "sweep-b"
/** 消える側の読み・削除が、遅い機械でも期限に掛からない長さ */
const TIMEOUT_MS = 1_500

const exists = async (name: string) => (await Dexie.getDatabaseNames()).includes(name)
const addTag = (id: string) =>
  getUserDb(id).tags.add({ id: "t", name: "野菜", createdAt: new Date(), updatedAt: new Date() })
const writeKey = async (id: string) =>
  deviceKeyStore.write(id, {
    generation: 1,
    method: "prf",
    dataKey: await importAesKey(generateDataKey()),
    lastUsedAt: Date.now(),
  })

const rawConnections: IDBDatabase[] = []
/** versionchange に応じない接続（止まっているほかのタブの代わり） */
function openRaw(name: string, version?: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, version)
    request.onsuccess = () => {
      rawConnections.push(request.result)
      resolve(request.result)
    }
    request.onerror = () => reject(request.error)
  })
}

let locks: FakeLocks
const sweep = (currentUserId: string | null = null, abortIf?: (id: string) => boolean) =>
  sweepUnrecordedUserDbs(currentUserId, { locks, abortIf, timeoutMs: TIMEOUT_MS })

beforeEach(() => {
  localStorage.clear()
  locks = new FakeLocks()
})

afterEach(async () => {
  vi.restoreAllMocks()
  rawConnections.splice(0).forEach((connection) => connection.close())
  await deleteUserDb(A)
  await deleteUserDb(B)
})

describe("sweepUnrecordedUserDbs（壊しにいく）", () => {
  it("グループの鍵の作り直しの写しだけがある DB も、鍵ごと残す", async () => {
    await getUserDb(A).keyStore.put({ id: "groupKeyResetCopy" } as never)
    await writeKey(A)
    await sweep()
    expect(await exists(userDbName(A))).toBe(true)
    expect(await deviceKeyStore.read(A)).not.toBeNull()
  })

  it("開けずに数えられない DB は残し、次の DB は消す", async () => {
    // 古い版のまま閉じない接続があると、アプリの版で開く読みが終わらない
    await openRaw(userDbName(A), 1)
    await addTag(B)

    await sweep()

    expect(await exists(userDbName(A))).toBe(true)
    expect(await exists(userDbName(B))).toBe(false)
  })

  it("削除がほかの接続に止められても、期限で次の DB に進む", async () => {
    await addTag(A)
    await addTag(B)
    await openRaw(userDbName(A))

    await sweep()

    expect(await exists(userDbName(B))).toBe(false)
  })

  it("1 つの DB のロックが失敗しても、次の DB は消す", async () => {
    await addTag(A)
    await addTag(B)
    const request = locks.request.bind(locks)
    vi.spyOn(locks, "request").mockImplementation((name, options, callback) =>
      name === syncLockName(A) ? Promise.reject(new DOMException("lost", "InvalidStateError")) : request(name, options, callback)
    )
    const error = vi.spyOn(console, "error").mockImplementation(() => {})

    await sweep()

    expect(await exists(userDbName(A))).toBe(true)
    expect(await exists(userDbName(B))).toBe(false)
    expect(error).toHaveBeenCalledOnce()
  })

  it.each([
    ["ログインした（lastKnownUser）", () => saveLastKnownUser({ id: A, name: "A", email: "a@example.com" })],
    ["消す記録に入った", () => localStorage.setItem(PENDING_USER_DB_DELETION_KEY, JSON.stringify([A]))],
  ])("鍵を消している間にそのユーザーが%sら、DB は消さない", async (_label, record) => {
    await addTag(A)
    const clear = deviceKeyStore.clear.bind(deviceKeyStore)
    vi.spyOn(deviceKeyStore, "clear").mockImplementation(async (id) => {
      await clear(id)
      record()
    })

    await sweep()

    expect(await getUserDb(A).tags.count()).toBe(1)
  })

  it("2 つのタブが同時に片付けても、例外にならず、消した DB を作り直さない", async () => {
    await addTag(A)
    await addTag(B)

    await Promise.all([sweep(), sweep()])

    expect(await exists(userDbName(A))).toBe(false)
    expect(await exists(userDbName(B))).toBe(false)
  })

  it("ID の形でない名前の DB には触れない", async () => {
    const names = [userDbName(""), userDbName("../x"), userDbName("x".repeat(65)), "other-u-abc"]
    for (const name of names) (await openRaw(name, 1)).close()

    await sweep()

    for (const name of names) {
      expect(await exists(name)).toBe(true)
      await Dexie.delete(name)
    }
    expect(locks.requests).toEqual([])
  })
})
