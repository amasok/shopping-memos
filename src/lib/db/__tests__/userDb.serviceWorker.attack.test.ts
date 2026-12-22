// @vitest-environment node
import "fake-indexeddb/auto"
import Dexie from "dexie"
import { expect, it, vi } from "vitest"
import { getUserDb, userDbName } from "../userDb"

/** 前の版の Service Worker が動いている間は、ユーザー DB を作らない・開かない（#299 の段階 4） */
const gate = vi.hoisted(() => {
  let release!: () => void
  const promise = new Promise<void>((resolve) => (release = resolve))
  return { promise, release: () => release(), ready: false }
})
vi.mock("@/lib/sw/currentServiceWorker", () => ({
  waitForCurrentServiceWorker: () => (gate.ready ? null : gate.promise),
}))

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
