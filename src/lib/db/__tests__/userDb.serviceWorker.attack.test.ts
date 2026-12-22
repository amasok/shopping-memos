// @vitest-environment node
import "fake-indexeddb/auto"
import Dexie from "dexie"
import { expect, it, vi } from "vitest"
import { getUserDb, userDbName } from "../userDb"
import { DB_OPEN_TIMEOUT_MS, isDbBlocked } from "../versionEvents"

/** 前の版の Service Worker が動いている間は、ユーザー DB を作らない・開かない（#299 の段階 4） */
const gate = vi.hoisted(() => {
  let release!: () => void
  const promise = new Promise<void>((resolve) => (release = resolve))
  return { promise, release: () => release(), ready: false }
})
vi.mock("@/lib/sw/currentServiceWorker", () => ({
  waitForCurrentServiceWorker: () => (gate.ready ? null : gate.promise),
}))

it("Service Worker の入れ替え待ちが長いと案内を出すが DB は開かない", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  try {
    const userId = crypto.randomUUID()
    const db = getUserDb(userId)
    const read = db.items.count().catch((error: Error) => error.name)
    await vi.advanceTimersByTimeAsync(DB_OPEN_TIMEOUT_MS)
    expect(isDbBlocked()).toBe(true)

    // 案内を出した後も、待ちを打ち切って開くことはない
    await vi.advanceTimersByTimeAsync(DB_OPEN_TIMEOUT_MS * 10)
    expect(db.isOpen()).toBe(false)
    expect(await Dexie.getDatabaseNames()).not.toContain(userDbName(userId))

    db.close()
    expect(isDbBlocked()).toBe(false)
    void read
  } finally {
    vi.useRealTimers()
  }
})

it("getUserDb の DB は、Service Worker を確かめ終わるまで、読み書きもトランザクションも進まない", async () => {
  const userId = crypto.randomUUID()
  const db = getUserDb(userId)
  const done: string[] = []
  const read = db.items.count().then(() => done.push("read"))
  const write = db.transaction("rw", db.meta, () => db.meta.put({ key: "cursor", value: "c1" })).then(() => done.push("write"))
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(done).toEqual([])
  expect(await Dexie.getDatabaseNames()).not.toContain(userDbName(userId))

  gate.ready = true
  gate.release()
  await Promise.all([read, write])
  expect(done).toHaveLength(2)
  await db.delete()
})
