// @vitest-environment node
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ShoppingMemosDB, type SyncQueueItem } from "@/lib/db"
import { getMeta, setMeta } from "@/lib/db/meta"
import type { SyncPullInput, SyncPullOutput, SyncPushInput, SyncPushOutput } from "@/shared/schemas/sync"
import { SyncEngine } from "../SyncEngine"
import { discardFailedOperation } from "../failedOperations"

const SERVER_TIME = "2026-11-17T10:00:00.000Z"
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`

let database: ShoppingMemosDB
let engines: SyncEngine[]

const failedOp = (n: number, entityId: string): SyncQueueItem => ({
  id: uuid(n),
  seq: n,
  entity: "item",
  entityId,
  type: "update",
  patch: { name: `local${n}` },
  clientTime: SERVER_TIME,
  retryCount: 0,
  status: "failed",
  lastError: "forbidden",
})

const page = (overrides: Partial<SyncPullOutput> = {}): SyncPullOutput => ({
  serverTime: SERVER_TIME,
  changes: { tags: [], items: [], lists: [], listItems: [] },
  memberships: { groupIds: [] },
  nextCursor: "c1",
  hasMore: false,
  ...overrides,
})
const serverItem = (n: number, name: string) => ({
  id: uuid(n), name, quantity: 1, tagIds: [], createdAt: SERVER_TIME, updatedAt: SERVER_TIME, deletedAt: null,
})
const applyAll = async (input: SyncPushInput): Promise<SyncPushOutput> => ({
  serverTime: SERVER_TIME,
  results: input.operations.map((o) => ({ opId: o.opId, status: "applied" as const })),
})
const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}
const addItem = (n: number, name: string) =>
  database.items.add({ id: uuid(n), name, quantity: 1, tagIds: [], createdAt: new Date(0), updatedAt: new Date(0) })

function engine(pull: (input: SyncPullInput) => Promise<SyncPullOutput>, db = database) {
  const instance = new SyncEngine({
    db,
    transport: { push: vi.fn(applyAll), pull: vi.fn(pull) },
    mode: "full",
    lockName: `epoch-${crypto.randomUUID()}`,
    locks: null,
    setTimer: () => 0,
    clearTimer: () => {},
  })
  engines.push(instance)
  return instance
}

beforeEach(() => {
  database = new ShoppingMemosDB(`engine-epoch-${crypto.randomUUID()}`)
  engines = []
})
afterEach(async () => {
  await Promise.all(engines.map((e) => e.stop()))
  vi.restoreAllMocks()
  await database.delete()
})

describe("cursorEpoch: 複数ページの pull の途中の破棄", () => {
  it("2 ページ目を取っている間に破棄されたら、2 ページ目のカーソルを書かず、カーソルなしで最初から取り直す", async () => {
    await addItem(1, "端末")
    await database.syncQueue.add(failedOp(1, uuid(1)))
    const gate = deferred<void>()
    const cursors: Array<string | undefined> = []
    const instance = engine(async (input) => {
      cursors.push(input.cursor)
      if (input.cursor === undefined && cursors.length === 1) return page({ nextCursor: "p1", hasMore: true })
      if (input.cursor === "p1") {
        await gate.promise
        return page({ nextCursor: "STALE", hasMore: false })
      }
      return page({ changes: { tags: [], items: [serverItem(1, "サーバー")], lists: [], listItems: [] }, nextCursor: "fresh" })
    })
    const running = instance.sync()
    await vi.waitFor(() => expect(cursors).toEqual([undefined, "p1"]))
    await instance.discardFailed(uuid(1))
    gate.resolve()
    await running
    await instance.sync()
    expect(await getMeta(database, "cursor")).not.toBe("STALE")
    expect((await database.items.get(uuid(1)))?.name).toBe("サーバー")
    // 破棄のあとの取り直しは、カーソルなし
    expect(cursors.slice(2).includes(undefined)).toBe(true)
  })

  it("途中で破棄されたあとの取り直しは、古いページのカーソルを引き継がない", async () => {
    await addItem(1, "端末")
    await database.syncQueue.add(failedOp(1, uuid(1)))
    const gate = deferred<void>()
    const cursors: Array<string | undefined> = []
    const instance = engine(async (input) => {
      cursors.push(input.cursor)
      if (cursors.length === 1) {
        await gate.promise
        return page({ nextCursor: "STALE", hasMore: true })
      }
      return page({ nextCursor: "fresh" })
    })
    const running = instance.sync()
    await vi.waitFor(() => expect(cursors).toHaveLength(1))
    await instance.discardFailed(uuid(1))
    gate.resolve()
    await running
    // 1 回目の返事を捨てて、同じ sync() の中でカーソルなしでもう 1 回取る
    expect(cursors[1]).toBeUndefined()
    expect(await getMeta(database, "cursor")).toBe("fresh")
  })
})

describe("cursorEpoch: 破棄が連続するとき", () => {
  it("取り直しの最中にもう 1 回破棄されても、2 回目の取り直しもカーソルなしで、最後の pull のカーソルが残る", async () => {
    await addItem(1, "a")
    await addItem(2, "b")
    await database.syncQueue.bulkAdd([failedOp(1, uuid(1)), failedOp(2, uuid(2))])
    const gates = [deferred<void>(), deferred<void>()]
    const cursors: Array<string | undefined> = []
    const instance = engine(async (input) => {
      const n = cursors.push(input.cursor)
      if (n <= 2) {
        await gates[n - 1].promise
        return page({ nextCursor: `STALE${n}`, hasMore: true })
      }
      return page({ nextCursor: "final" })
    })
    const running = instance.sync()
    await vi.waitFor(() => expect(cursors).toHaveLength(1))
    await instance.discardFailed(uuid(1))
    gates[0].resolve()
    await vi.waitFor(() => expect(cursors).toHaveLength(2))
    await instance.discardFailed(uuid(2))
    gates[1].resolve()
    await running
    expect(cursors.slice(0, 3)).toEqual([undefined, undefined, undefined])
    expect(await getMeta(database, "cursor")).not.toMatch(/^STALE/)
  })

  it("破棄が続けて起きるたびに印が変わる（同じ印を使い回さない）", async () => {
    await database.syncQueue.bulkAdd([failedOp(1, uuid(1)), failedOp(2, uuid(2))])
    await discardFailedOperation(database, uuid(1))
    const first = await getMeta(database, "cursorEpoch")
    await discardFailedOperation(database, uuid(2))
    const second = await getMeta(database, "cursorEpoch")
    expect(first).toBeTruthy()
    expect(second).toBeTruthy()
    expect(second).not.toBe(first)
  })

  it("failed でない操作の破棄は、印もカーソルも変えない", async () => {
    await setMeta(database, "cursor", "c0")
    await setMeta(database, "cursorEpoch", "e0")
    await database.syncQueue.add({ ...failedOp(1, uuid(1)), status: "pending", lastError: undefined })
    expect(await discardFailedOperation(database, uuid(1))).toBe(false)
    expect(await discardFailedOperation(database, uuid(99))).toBe(false)
    expect(await getMeta(database, "cursor")).toBe("c0")
    expect(await getMeta(database, "cursorEpoch")).toBe("e0")
  })
})

describe("cursorEpoch: pull の最初の読みと破棄が重なるとき", () => {
  it("pull が始まった直後（最初の pull の返事の前）の破棄でも、古いカーソルで取った返事を書き戻さない", async () => {
    await addItem(1, "端末")
    await database.syncQueue.add(failedOp(1, uuid(1)))
    await setMeta(database, "cursor", "c0")
    const gate = deferred<void>()
    const cursors: Array<string | undefined> = []
    const instance = engine(async (input) => {
      const n = cursors.push(input.cursor)
      if (n === 1) {
        await gate.promise
        return page({ nextCursor: "STALE" })
      }
      return page({ changes: { tags: [], items: [serverItem(1, "サーバー")], lists: [], listItems: [] }, nextCursor: "fresh" })
    })
    const running = instance.sync()
    await vi.waitFor(() => expect(cursors).toEqual(["c0"]))
    await discardFailedOperation(database, uuid(1))
    gate.resolve()
    await running
    expect(await getMeta(database, "cursor")).toBe("fresh")
    expect((await database.items.get(uuid(1)))?.name).toBe("サーバー")
  })

  it("カーソルと印の読みは 1 つのトランザクション: 読みの途中に割り込んだ破棄でも、古いカーソルと新しい印の組にならない", async () => {
    await setMeta(database, "cursor", "c0")
    await setMeta(database, "cursorEpoch", "e0")
    await database.syncQueue.add(failedOp(1, uuid(1)))
    const cursors: Array<string | undefined> = []
    const instance = engine(async (input) => {
      cursors.push(input.cursor)
      return page({ nextCursor: "next" })
    })
    // 破棄を pull の読みと同時に始める
    await Promise.all([instance.sync(), discardFailedOperation(database, uuid(1))])
    await instance.sync()
    // どの順で入っても、最後に残るカーソルは「破棄後に取ったもの」か「破棄で消えたまま」。古い c0 が戻ってはならない
    expect(await getMeta(database, "cursor")).not.toBe("c0")
  })
})

describe("cursorEpoch: 印のない既存の端末", () => {
  it("印がない端末の通常の pull は、印を作らずカーソルを書く", async () => {
    const instance = engine(async () => page({ nextCursor: "n1" }))
    await instance.sync()
    expect(await getMeta(database, "cursorEpoch")).toBeUndefined()
    expect(await getMeta(database, "cursor")).toBe("n1")
  })

  it("印がない端末で pull の最中に破棄（初めての印）が入っても、書き戻さずに取り直す", async () => {
    await database.syncQueue.add(failedOp(1, uuid(1)))
    expect(await getMeta(database, "cursorEpoch")).toBeUndefined()
    const gate = deferred<void>()
    const cursors: Array<string | undefined> = []
    const instance = engine(async (input) => {
      const n = cursors.push(input.cursor)
      if (n === 1) {
        await gate.promise
        return page({ nextCursor: "STALE" })
      }
      return page({ nextCursor: "fresh" })
    })
    const running = instance.sync()
    await vi.waitFor(() => expect(cursors).toHaveLength(1))
    await discardFailedOperation(database, uuid(1))
    gate.resolve()
    await running
    expect(await getMeta(database, "cursor")).toBe("fresh")
  })

  it("印がある端末で、印が消えた（undefined に戻った）場合も、変わったとみなして取り直す", async () => {
    await setMeta(database, "cursorEpoch", "e0")
    const gate = deferred<void>()
    const cursors: Array<string | undefined> = []
    const instance = engine(async (input) => {
      const n = cursors.push(input.cursor)
      if (n === 1) {
        await gate.promise
        return page({ nextCursor: "STALE" })
      }
      return page({ nextCursor: "fresh" })
    })
    const running = instance.sync()
    await vi.waitFor(() => expect(cursors).toHaveLength(1))
    await database.meta.delete("cursorEpoch")
    gate.resolve()
    await running
    expect(await getMeta(database, "cursor")).toBe("fresh")
  })
})

describe("cursorEpoch: 別のタブ（同じ DB を開いた別のエンジン）の破棄", () => {
  it("別のエンジンが破棄しても、動いている pull は古いカーソルを書き戻さない", async () => {
    await addItem(1, "端末")
    await database.syncQueue.add(failedOp(1, uuid(1)))
    const other = new ShoppingMemosDB(database.name)
    try {
      const gate = deferred<void>()
      const cursors: Array<string | undefined> = []
      const tabA = engine(async (input) => {
        const n = cursors.push(input.cursor)
        if (n === 1) {
          await gate.promise
          return page({ nextCursor: "STALE" })
        }
        return page({ changes: { tags: [], items: [serverItem(1, "サーバー")], lists: [], listItems: [] }, nextCursor: "fresh" })
      })
      const tabB = engine(async () => page(), other)
      const running = tabA.sync()
      await vi.waitFor(() => expect(cursors).toHaveLength(1))
      await tabB.discardFailed(uuid(1))
      gate.resolve()
      await running
      // 破棄した側のタブの背景の同期もカーソルを書くので、「古い返事のカーソル」でないことを確かめる
      expect(await getMeta(database, "cursor")).not.toBe("STALE")
      expect((await database.items.get(uuid(1)))?.name).toBe("サーバー")
    } finally {
      other.close()
    }
  })
})

describe("discard と pull の同時実行での行の戻り方", () => {
  it("更新の破棄と pull を同時に始めても、最後は端末の行がサーバーの値になり、キューは空になる", async () => {
    await addItem(1, "端末")
    await database.syncQueue.add(failedOp(1, uuid(1)))
    await setMeta(database, "cursor", "c0")
    const instance = engine(async (input) =>
      input.cursor === undefined
        ? page({ changes: { tags: [], items: [serverItem(1, "サーバー")], lists: [], listItems: [] }, nextCursor: "fresh" })
        : page({ nextCursor: "c0" })
    )
    await Promise.all([instance.sync(), instance.discardFailed(uuid(1))])
    await instance.sync()
    expect((await database.items.get(uuid(1)))?.name).toBe("サーバー")
    expect(await database.syncQueue.count()).toBe(0)
  })

  it("作成の破棄と pull を同時に始めても、破棄した行はサーバーに無ければ戻ってこない", async () => {
    await addItem(1, "作ったもの")
    await database.syncQueue.add({ ...failedOp(1, uuid(1)), type: "create", patch: { name: "作ったもの" } })
    const instance = engine(async () => page({ nextCursor: "n" }))
    await Promise.all([instance.sync(), instance.discardFailed(uuid(1))])
    await instance.sync()
    expect(await database.items.get(uuid(1))).toBeUndefined()
    expect(await database.syncQueue.count()).toBe(0)
  })

  it("pull の返事が取り直しの前に端末の行を古い値で書いても、取り直しでサーバーの最新に直る", async () => {
    await addItem(1, "端末")
    await database.syncQueue.add(failedOp(1, uuid(1)))
    const gate = deferred<void>()
    let n = 0
    const instance = engine(async () => {
      n++
      if (n === 1) {
        await gate.promise
        return page({ changes: { tags: [], items: [serverItem(1, "古いサーバー")], lists: [], listItems: [] }, nextCursor: "STALE" })
      }
      return page({ changes: { tags: [], items: [{ ...serverItem(1, "新しいサーバー"), updatedAt: "2026-11-17T11:00:00.000Z" }], lists: [], listItems: [] }, nextCursor: "fresh" })
    })
    const running = instance.sync()
    await vi.waitFor(() => expect(n).toBe(1))
    await discardFailedOperation(database, uuid(1))
    gate.resolve()
    await running
    expect((await database.items.get(uuid(1)))?.name).toBe("新しいサーバー")
    expect(await getMeta(database, "cursor")).toBe("fresh")
  })
})
