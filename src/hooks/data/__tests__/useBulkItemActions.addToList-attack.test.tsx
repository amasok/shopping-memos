import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import { ShoppingMemosDB, db as guestDb } from "@/lib/db"
import { createClock } from "@/infrastructure/local/clock"
import * as catalogRepository from "@/infrastructure/local/catalogRepository"
import * as shoppingRepository from "@/infrastructure/local/shoppingRepository"
import type { LocalStore } from "@/infrastructure/local/repository"
import { flushPromises } from "@/test/settle"

/**
 * リストへの追加の攻撃テスト（#293）
 *
 * コンテキストをモックし、本物の useItemMutations・useListMutations を通す。
 * ゲストはゲスト DB（fake-indexeddb）に書き、ログイン中は端末の DB の書き込みを state の関数で見る
 */
const state = vi.hoisted(() => ({
  user: null as null | { id: string },
  isMergeCompleted: false,
  engine: null as null | { getClock: () => unknown },
  userDb: null as unknown,
  deleteItem: vi.fn(),
  addItemToList: vi.fn(),
}))

vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: state.user, isLoading: false }) }))
vi.mock("@/contexts/GroupContext", () => ({ useGroup: () => ({ selectedGroupId: undefined }) }))
vi.mock("@/contexts/DataMergeContext", () => ({ useDataMerge: () => ({ isMergeCompleted: state.isMergeCompleted }) }))
vi.mock("@/contexts/SyncContext", () => ({
  useSync: () => ({ engine: state.engine, requestSync: vi.fn(), lastSyncAt: new Date() }),
}))
vi.mock("@/lib/db/provider", () => ({ useDB: () => ({ isReady: true }) }))
vi.mock("@/lib/db/userDb", () => ({ getUserDb: () => state.userDb }))
// ログイン中は、端末の DB の書き込みを state の関数に渡す（引数は商品の ID か入力だけ）。ゲストは本物を通す
vi.mock("@/infrastructure/local/catalogRepository", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/infrastructure/local/catalogRepository")>()
  return {
    ...actual,
    deleteItem: (store: Parameters<typeof actual.deleteItem>[0], id: string) =>
      state.user ? state.deleteItem({ id }) : actual.deleteItem(store, id),
  }
})
vi.mock("@/infrastructure/local/shoppingRepository", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/infrastructure/local/shoppingRepository")>()
  return {
    ...actual,
    addItemToList: (
      store: Parameters<typeof actual.addItemToList>[0],
      input: Parameters<typeof actual.addItemToList>[1]
    ) => (state.user ? state.addItemToList(input) : actual.addItemToList(store, input)),
  }
})

import { useBulkItemActions } from "../useBulkItemActions"

let loggedInDb: ShoppingMemosDB | null = null

function asLoggedIn() {
  loggedInDb = new ShoppingMemosDB(`bulk-add-${crypto.randomUUID()}`)
  state.userDb = loggedInDb
  state.user = { id: "u1" }
  state.isMergeCompleted = true
  state.engine = { getClock: () => createClock(0) }
}

beforeEach(async () => {
  state.user = null
  state.isMergeCompleted = false
  state.engine = null
  state.userDb = null
  state.deleteItem.mockReset().mockResolvedValue({ success: true })
  state.addItemToList.mockReset().mockResolvedValue({ id: "li" })
  vi.spyOn(console, "error").mockImplementation(() => {})
  await guestDb.items.clear()
  await guestDb.tags.clear()
  await guestDb.lists.clear()
  await guestDb.listItems.clear()
})
afterEach(async () => {
  vi.restoreAllMocks()
  await loggedInDb?.delete()
  loggedInDb = null
})

describe("リストへの追加の攻撃（ログイン中。#293）", () => {
  beforeEach(asLoggedIn)

  it("空の ID 列なら何も送らず、失敗にもしない", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addToList("L", [])
    })
    expect(res).toEqual({ done: [], failed: false })
    expect(state.addItemToList).not.toHaveBeenCalled()
  })

  it("Error でない値で拒否されても失敗として止まり、isRunning は戻る", async () => {
    state.addItemToList.mockRejectedValueOnce("string failure")
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addToList("L", ["a", "b"])
    })
    expect(res).toEqual({ done: [], failed: true })
    expect(state.addItemToList).toHaveBeenCalledTimes(1)
    expect(result.current.isRunning).toBe(false)
  })

  it("同期で投げられても失敗として止まる", async () => {
    state.addItemToList.mockImplementationOnce(() => {
      throw new Error("sync throw")
    })
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addToList("L", ["a"])
    })
    expect(res).toEqual({ done: [], failed: true })
    expect(result.current.isRunning).toBe(false)
  })

  it("失敗のあとの押し直しは、残りだけを足して済んだ商品を二重に送らない", async () => {
    state.addItemToList.mockImplementation(async ({ itemId }: { itemId: string }) => {
      if (itemId === "b" && state.addItemToList.mock.calls.length <= 2) throw new Error("boom")
      return { id: "li" }
    })
    const { result } = renderHook(() => useBulkItemActions())
    let first: { done: string[]; failed: boolean } | null = null
    await act(async () => {
      first = await result.current.addToList("L", ["a", "b", "c"])
    })
    expect(first).toEqual({ done: ["a"], failed: true })
    const remaining = ["a", "b", "c"].filter((id) => !first!.done.includes(id))
    await act(async () => {
      await result.current.addToList("L", remaining)
    })
    const sent = state.addItemToList.mock.calls.map((c) => c[0].itemId)
    expect(sent).toEqual(["a", "b", "b", "c"])
  })

  it("失敗のあとは次の操作を受け付ける（排他が解ける）", async () => {
    state.addItemToList.mockRejectedValueOnce(new Error("boom"))
    const { result } = renderHook(() => useBulkItemActions())
    await act(async () => {
      await result.current.addToList("L", ["a"])
    })
    let res: unknown
    await act(async () => {
      res = await result.current.deleteItems(["a"])
    })
    expect(res).toEqual({ failed: 0 })
  })

  it("ほかの一括の操作の処理中は、リストへの追加を始めない", async () => {
    let release!: () => void
    state.deleteItem.mockImplementationOnce(() => new Promise((r) => (release = () => r({ success: true }))))
    const { result } = renderHook(() => useBulkItemActions())
    let del!: Promise<unknown>
    let res: unknown
    await act(async () => {
      del = result.current.deleteItems(["a"])
      res = await result.current.addToList("L", ["b"])
    })
    expect(res).toBeNull()
    expect(state.addItemToList).not.toHaveBeenCalled()
    await act(async () => {
      release()
      await del
    })
  })

  it("前の商品の追加が終わるまで次を送らない（同時に 2 件走らない）", async () => {
    let inflight = 0
    let maxInflight = 0
    state.addItemToList.mockImplementation(async () => {
      inflight += 1
      maxInflight = Math.max(maxInflight, inflight)
      // 待たずに次を送る実装なら、この間に 2 件目が始まる
      await flushPromises()
      inflight -= 1
      return { id: "li" }
    })
    const { result } = renderHook(() => useBulkItemActions())
    await act(async () => {
      await result.current.addToList("L", ["a", "b", "c"])
    })
    expect(maxInflight).toBe(1)
  })
})

describe("リストへの追加の攻撃（ゲスト）", () => {
  it("存在しないリストへの追加は失敗として返し、何も作らない", async () => {
    const a = await catalogRepository.createItem({ db: guestDb, clock: createClock(0), queue: false }, { name: "A", quantity: 1, tagIds: [] })
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addToList("no-such-list", [a.id])
    })
    expect(res).toEqual({ done: [], failed: true })
    expect(await guestDb.listItems.count()).toBe(0)
  })

  it("消えた商品が混ざっていたらそこで止め、手前の商品だけが足される", async () => {
    const store: LocalStore = { db: guestDb, clock: createClock(0), queue: false }
    const list = await shoppingRepository.createList(store, { name: "L" })
    const a = await catalogRepository.createItem(store, { name: "A", quantity: 1, tagIds: [] })
    const c = await catalogRepository.createItem(store, { name: "C", quantity: 1, tagIds: [] })
    const { result } = renderHook(() => useBulkItemActions())
    let res: { done: string[]; failed: boolean } | null = null
    await act(async () => {
      res = await result.current.addToList(list.id, [a.id, "gone", c.id])
    })
    expect(res).toEqual({ done: [a.id], failed: true })
    expect((await guestDb.listItems.toArray()).map((e) => e.name)).toEqual(["A"])
  })
})
