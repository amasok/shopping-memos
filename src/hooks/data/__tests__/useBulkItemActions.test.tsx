import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import { ShoppingMemosDB, db as guestDb, type SyncQueueItem } from "@/lib/db"
import { createClock } from "@/infrastructure/local/clock"
import * as catalogRepository from "@/infrastructure/local/catalogRepository"
import * as shoppingRepository from "@/infrastructure/local/shoppingRepository"
import type { LocalStore } from "@/infrastructure/local/repository"

/**
 * 選んだ商品の一括の操作（#256。catalog「選んだ商品の削除」「…へのタグの一括付け」「選んだ商品の削除とタグの一括付けの一部の失敗」「一括の操作の処理中」）
 *
 * コンテキストをモックし、本物の useItemMutations・useListMutations を通す。
 * ゲストはゲスト DB（fake-indexeddb）、ログイン中はテスト用のユーザー DB に書く。
 * 端末の DB のリポジトリの関数は、本物を包んだモックにして、呼ばれ方と失敗を確かめる
 */
const state = vi.hoisted(() => ({
  user: null as null | { id: string },
  isMergeCompleted: false,
  engine: null as null | { getClock: () => unknown },
  userDb: null as unknown,
}))

vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: state.user, isLoading: false }) }))
vi.mock("@/contexts/GroupContext", () => ({ useGroup: () => ({ selectedGroupId: undefined }) }))
vi.mock("@/contexts/DataMergeContext", () => ({ useDataMerge: () => ({ isMergeCompleted: state.isMergeCompleted }) }))
vi.mock("@/contexts/SyncContext", () => ({
  useSync: () => ({ engine: state.engine, requestSync: vi.fn(), lastSyncAt: new Date() }),
}))
vi.mock("@/lib/db/provider", () => ({ useDB: () => ({ isReady: true }) }))
vi.mock("@/lib/db/userDb", () => ({ getUserDb: () => state.userDb }))
vi.mock("@/infrastructure/local/catalogRepository", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/infrastructure/local/catalogRepository")>()
  return { ...actual, deleteItem: vi.fn(actual.deleteItem), updateItem: vi.fn(actual.updateItem) }
})
vi.mock("@/infrastructure/local/shoppingRepository", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/infrastructure/local/shoppingRepository")>()
  return { ...actual, addItemToList: vi.fn(actual.addItemToList) }
})

import { useBulkItemActions } from "../useBulkItemActions"

const deleteItem = vi.mocked(catalogRepository.deleteItem)
const updateItem = vi.mocked(catalogRepository.updateItem)
const addItemToList = vi.mocked(shoppingRepository.addItemToList)

const item = (id: string, tagIds: string[] = [], extra: Partial<{ name: string; quantity: number; memo: string }> = {}) => ({
  id,
  name: extra.name ?? `商品${id}`,
  quantity: extra.quantity ?? 1,
  memo: extra.memo,
  tagIds,
})

let loggedInDb: ShoppingMemosDB | null = null

/** ログイン中（merge 済み）。リポジトリの書き込みは、呼ばれた入力だけを記録して何もしない */
function asLoggedIn() {
  loggedInDb = new ShoppingMemosDB(`bulk-login-${crypto.randomUUID()}`)
  state.userDb = loggedInDb
  state.user = { id: "u1" }
  state.isMergeCompleted = true
  state.engine = { getClock: () => createClock(0) }
  deleteItem.mockImplementation(async () => {})
  updateItem.mockImplementation(async () => {})
  addItemToList.mockImplementation(async () => ({}) as never)
}

beforeEach(async () => {
  state.user = null
  state.isMergeCompleted = false
  state.engine = null
  state.userDb = null
  deleteItem.mockReset()
  updateItem.mockReset()
  addItemToList.mockReset()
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

describe("一括の削除（ログイン中）", () => {
  beforeEach(asLoggedIn)

  it("確認してから選んだ商品を削除する: 選んだ順に 1 件ずつ消す", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.deleteItems(["a", "b"])
    })
    expect(deleteItem.mock.calls.map((c) => c[1])).toEqual(["a", "b"])
    expect(res).toEqual({ failed: 0 })
    expect(result.current.isRunning).toBe(false)
  })

  it("一部の商品の削除に失敗しても残りを消して件数を返す", async () => {
    deleteItem.mockImplementation(async (_store, id) => {
      if (id === "b") throw new Error("boom")
    })
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.deleteItems(["a", "b", "c"])
    })
    expect(deleteItem.mock.calls.map((c) => c[1])).toEqual(["a", "b", "c"])
    expect(res).toEqual({ failed: 1 })
  })

  it("処理中は削除するを二度押しても 1 回だけ消す", async () => {
    let release!: () => void
    deleteItem.mockImplementationOnce(() => new Promise<void>((r) => (release = () => r())))
    const { result } = renderHook(() => useBulkItemActions())
    let first!: Promise<unknown>
    let second: unknown
    await act(async () => {
      first = result.current.deleteItems(["a", "b"])
      second = await result.current.deleteItems(["a", "b"])
    })
    expect(second).toBeNull()
    expect(result.current.isRunning).toBe(true)
    // 走っている間は、別の操作も始めない
    let other: unknown
    await act(async () => {
      other = await result.current.addTags([item("a")], ["t"])
    })
    expect(other).toBeNull()
    await act(async () => {
      release()
      await first
    })
    expect(deleteItem.mock.calls.map((c) => c[1])).toEqual(["a", "b"])
    expect(updateItem).not.toHaveBeenCalled()
    expect(result.current.isRunning).toBe(false)
  })
})

describe("タグの一括付け（ログイン中）", () => {
  beforeEach(asLoggedIn)

  it("選んだ商品にタグをまとめてつけ、もとのタグも残す。名前・数量・メモは渡さない", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addTags([item("a", ["x"], { memo: "メモ", quantity: 3 }), item("b")], ["t"])
    })
    expect(updateItem.mock.calls.map((c) => c[1])).toEqual([
      { id: "a", tagIds: ["x", "t"] },
      { id: "b", tagIds: ["t"] },
    ])
    expect(res).toEqual({ failed: 0 })
  })

  it("もうついているタグは重ねずその商品は書かない", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    await act(async () => {
      await result.current.addTags([item("a", ["t"]), item("b")], ["t", "t"])
    })
    expect(updateItem.mock.calls.map((c) => c[1])).toEqual([{ id: "b", tagIds: ["t"] }])
  })

  it("タグが上限を超える商品には書かずに失敗と数える", async () => {
    const full = Array.from({ length: 50 }, (_, i) => `full-${i}`)
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addTags([item("a", full), item("b")], ["t"])
    })
    expect(updateItem.mock.calls.map((c) => (c[1] as { id: string }).id)).toEqual(["b"])
    expect(res).toEqual({ failed: 1 })
  })

  it("上限ちょうどになる商品は書く", async () => {
    const tags49 = Array.from({ length: 49 }, (_, i) => `x-${i}`)
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addTags([item("a", tags49)], ["t"])
    })
    expect(updateItem).toHaveBeenCalledTimes(1)
    expect(res).toEqual({ failed: 0 })
  })

  it("一部の商品のタグ付けに失敗したら件数を返し、残りは続ける", async () => {
    updateItem.mockImplementation(async (_store, input) => {
      if ((input as { id: string }).id === "a") throw new Error("boom")
    })
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addTags([item("a"), item("b")], ["t"])
    })
    expect(updateItem.mock.calls.map((c) => (c[1] as { id: string }).id)).toEqual(["a", "b"])
    expect(res).toEqual({ failed: 1 })
  })
})

describe("選んだ商品のリストへの追加（ログイン中。#293）", () => {
  beforeEach(asLoggedIn)

  it("選んだ商品を選んだリストに追加する: 選んだ順に 1 件ずつ足す", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addToList("L", ["a", "b"])
    })
    expect(addItemToList.mock.calls.map((c) => c[1])).toEqual([
      { listId: "L", itemId: "a" },
      { listId: "L", itemId: "b" },
    ])
    expect(res).toEqual({ done: ["a", "b"], failed: false })
    expect(result.current.isRunning).toBe(false)
  })

  it("リストへの追加が途中で失敗するとそこで止め、足せた商品だけを返す", async () => {
    addItemToList.mockImplementation(async (_store, input) => {
      if (input.itemId === "b") throw new Error("boom")
      return {} as never
    })
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addToList("L", ["a", "b", "c"])
    })
    expect(addItemToList.mock.calls.map((c) => c[1].itemId)).toEqual(["a", "b"])
    expect(res).toEqual({ done: ["a"], failed: true })
  })

  it("処理中はリストに追加を二度押しても 1 回だけ足す", async () => {
    let release!: () => void
    addItemToList.mockImplementationOnce(() => new Promise((r) => (release = () => r({} as never))))
    const { result } = renderHook(() => useBulkItemActions())
    let first!: Promise<unknown>
    let second: unknown
    await act(async () => {
      first = result.current.addToList("L", ["a"])
      second = await result.current.addToList("L", ["a"])
    })
    expect(second).toBeNull()
    // 走っている間は、別の一括の操作も始めない
    let other: unknown
    await act(async () => {
      other = await result.current.deleteItems(["a"])
    })
    expect(other).toBeNull()
    await act(async () => {
      release()
      await first
    })
    expect(addItemToList).toHaveBeenCalledTimes(1)
    expect(deleteItem).not.toHaveBeenCalled()
  })
})

describe("ゲスト（端末の DB）", () => {
  const guestStore = (): LocalStore => ({ db: guestDb, clock: createClock(0), queue: false })

  it("ゲストにはグループの移動の操作がない", () => {
    const { result } = renderHook(() => useBulkItemActions())
    expect(Object.keys(result.current).sort()).toEqual(["addTags", "addToList", "deleteItems", "isRunning"])
  })

  it("タグを一括でつけても名前・数量・メモは変わらない", async () => {
    const tag = await catalogRepository.createTag(guestStore(), { name: "T" })
    const a = await catalogRepository.createItem(guestStore(), { name: "牛乳", quantity: 3, memo: "低脂肪", tagIds: [] })
    const { result } = renderHook(() => useBulkItemActions())
    await act(async () => {
      await result.current.addTags([{ ...a, memo: a.memo }], [tag.id])
    })
    expect(await guestDb.items.get(a.id)).toMatchObject({ name: "牛乳", quantity: 3, memo: "低脂肪", tagIds: [tag.id] })
  })

  it("ゲストは端末の DB のリストに追加する: 名前・数量・メモ・タグを写す", async () => {
    const list = await shoppingRepository.createList(guestStore(), { name: "L" })
    const a = await catalogRepository.createItem(guestStore(), { name: "牛乳", quantity: 2, memo: "低脂肪", tagIds: ["t1"] })
    const b = await catalogRepository.createItem(guestStore(), { name: "卵", quantity: 1, tagIds: [] })
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addToList(list.id, [a.id, b.id])
    })
    expect(res).toEqual({ done: [a.id, b.id], failed: false })
    const entries = await guestDb.listItems.where("listId").equals(list.id).toArray()
    expect(entries.map((e) => ({ name: e.name, quantity: e.quantity, memo: e.memo, tagIds: e.tagIds, checked: e.checked }))).toEqual(
      expect.arrayContaining([
        { name: "牛乳", quantity: 2, memo: "低脂肪", tagIds: ["t1"], checked: false },
        { name: "卵", quantity: 1, memo: undefined, tagIds: [], checked: false },
      ])
    )
    expect(entries).toHaveLength(2)
  })

  it("ゲストでも、完了したリストへの追加は失敗として返す", async () => {
    const list = await shoppingRepository.createList(guestStore(), { name: "L" })
    await guestDb.lists.update(list.id, { status: "completed" })
    const a = await catalogRepository.createItem(guestStore(), { name: "A", quantity: 1, tagIds: [] })
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addToList(list.id, [a.id])
    })
    expect(res).toEqual({ done: [], failed: true })
    expect(await guestDb.listItems.count()).toBe(0)
  })

  it("選んだ商品を消し、ほかの商品は残す", async () => {
    const a = await catalogRepository.createItem(guestStore(), { name: "A", quantity: 1, tagIds: [] })
    const b = await catalogRepository.createItem(guestStore(), { name: "B", quantity: 1, tagIds: [] })
    const c = await catalogRepository.createItem(guestStore(), { name: "C", quantity: 1, tagIds: [] })
    const { result } = renderHook(() => useBulkItemActions())
    await act(async () => {
      await result.current.deleteItems([a.id, b.id])
    })
    expect((await guestDb.items.toArray()).map((i) => i.id)).toEqual([c.id])
  })
})

describe("ローカルファースト（ユーザー DB とキュー）", () => {
  let userDb: ShoppingMemosDB
  const store = (): LocalStore => ({ db: userDb, clock: createClock(0), queue: true })

  beforeEach(() => {
    userDb = new ShoppingMemosDB(`bulk-test-${crypto.randomUUID()}`)
    state.userDb = userDb
    state.user = { id: "u1" }
    state.isMergeCompleted = true
    state.engine = { getClock: () => createClock(0) }
  })
  afterEach(async () => {
    await userDb.delete()
  })

  it("ローカルファーストでは選んだ商品の削除をそれぞれキューに積む", async () => {
    const a = await catalogRepository.createItem(store(), { name: "A", quantity: 1, tagIds: [] })
    const b = await catalogRepository.createItem(store(), { name: "B", quantity: 1, tagIds: [] })
    await userDb.syncQueue.clear()
    const { result } = renderHook(() => useBulkItemActions())
    expect(result.current).not.toHaveProperty("moveItems")
    await act(async () => {
      await result.current.deleteItems([a.id, b.id])
    })
    expect(await userDb.items.count()).toBe(0)
    const ops = (await userDb.syncQueue.orderBy("seq").toArray()) as SyncQueueItem[]
    expect(ops.map((o) => [o.entity, o.type, o.entityId])).toEqual([
      ["item", "delete", a.id],
      ["item", "delete", b.id],
    ])
  })

  it("ローカルファーストではリストへの追加をキューに積む", async () => {
    const list = await shoppingRepository.createList(store(), { name: "L" })
    const a = await catalogRepository.createItem(store(), { name: "A", quantity: 1, tagIds: [] })
    const b = await catalogRepository.createItem(store(), { name: "B", quantity: 1, tagIds: [] })
    await userDb.syncQueue.clear()
    const { result } = renderHook(() => useBulkItemActions())
    await act(async () => {
      await result.current.addToList(list.id, [a.id, b.id])
    })
    const entries = await userDb.listItems.where("listId").equals(list.id).toArray()
    expect(entries.map((e) => e.name).sort()).toEqual(["A", "B"])
    const ops = (await userDb.syncQueue.orderBy("seq").toArray()) as SyncQueueItem[]
    expect(ops.map((o) => [o.entity, o.type])).toEqual([
      ["listItem", "create"],
      ["listItem", "create"],
    ])
    expect(ops.map((o) => o.entityId).sort()).toEqual(entries.map((e) => e.id).sort())
  })

  it("タグを一括でつけても名前・数量・メモは変わらず、キューにはタグだけを積む", async () => {
    const tag = await catalogRepository.createTag(store(), { name: "T" })
    const a = await catalogRepository.createItem(store(), { name: "牛乳", quantity: 3, memo: "低脂肪", tagIds: [] })
    await userDb.syncQueue.clear()
    const { result } = renderHook(() => useBulkItemActions())
    await act(async () => {
      await result.current.addTags([{ ...a, memo: a.memo }], [tag.id])
    })
    expect(await userDb.items.get(a.id)).toMatchObject({ name: "牛乳", quantity: 3, memo: "低脂肪", tagIds: [tag.id] })
    const ops = (await userDb.syncQueue.toArray()) as SyncQueueItem[]
    expect(ops.map((o) => o.patch)).toEqual([{ tagIds: [tag.id] }])
  })
})
