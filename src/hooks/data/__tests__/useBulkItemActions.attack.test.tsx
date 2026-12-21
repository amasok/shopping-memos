import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import { ShoppingMemosDB } from "@/lib/db"
import { createClock } from "@/infrastructure/local/clock"

/**
 * 壊しにいく側: 一括の操作の二重実行・一部失敗・タグの上限（#256）
 * ログイン中（ユーザー DB）で、端末の DB のリポジトリの書き込みをモックに差し替えて、呼ばれ方と失敗を確かめる
 */
const state = vi.hoisted(() => ({
  user: null as null | { id: string },
  isMergeCompleted: false,
  userDb: null as unknown,
  updateItem: vi.fn(),
  deleteItem: vi.fn(),
}))

vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: state.user, isLoading: false }) }))
vi.mock("@/contexts/GroupContext", () => ({ useGroup: () => ({ selectedGroupId: undefined }) }))
vi.mock("@/contexts/DataMergeContext", () => ({ useDataMerge: () => ({ isMergeCompleted: state.isMergeCompleted }) }))
vi.mock("@/contexts/SyncContext", () => ({
  useSync: () => ({ engine: { getClock: () => createClock(0) }, requestSync: vi.fn(), lastSyncAt: new Date() }),
}))
vi.mock("@/lib/db/provider", () => ({ useDB: () => ({ isReady: true }) }))
vi.mock("@/lib/db/userDb", () => ({ getUserDb: () => state.userDb }))
// 書き込みは state の関数に渡す（引数は商品の ID か入力だけ）
vi.mock("@/infrastructure/local/catalogRepository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/infrastructure/local/catalogRepository")>()),
  deleteItem: (_store: unknown, id: string) => state.deleteItem({ id }),
  updateItem: (_store: unknown, input: unknown) => state.updateItem(input),
}))

import { useBulkItemActions } from "../useBulkItemActions"

const item = (id: string, tagIds: string[] = [], extra: Partial<{ name: string; quantity: number; memo: string }> = {}) => ({
  id,
  name: extra.name ?? `商品${id}`,
  quantity: extra.quantity ?? 1,
  memo: extra.memo,
  tagIds,
})
const tagIds = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`)

let userDb: ShoppingMemosDB

beforeEach(() => {
  userDb = new ShoppingMemosDB(`bulk-attack-${crypto.randomUUID()}`)
  state.userDb = userDb
  state.user = { id: "u1" }
  state.isMergeCompleted = true
  state.updateItem.mockReset().mockImplementation(async (input: { id: string }) => ({ id: input.id }))
  state.deleteItem.mockReset().mockResolvedValue(undefined)
  vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(async () => {
  vi.restoreAllMocks()
  await userDb.delete()
})

describe("useBulkItemActions: 二重実行（壊しにいく側）", () => {
  it("削除の処理中にタグ付け・リストへの追加を呼んでも null で何もせず、終わったあとは次の操作を受ける", async () => {
    let release!: () => void
    state.deleteItem.mockImplementationOnce(() => new Promise<void>((r) => (release = () => r())))
    const { result } = renderHook(() => useBulkItemActions())
    let first!: Promise<unknown>
    let tag: unknown
    let add: unknown
    await act(async () => {
      first = result.current.deleteItems(["a"])
      tag = await result.current.addTags([item("y")], ["t"])
      add = await result.current.addToList("L", ["y"])
    })
    expect(tag).toBeNull()
    expect(add).toBeNull()
    expect(state.updateItem).not.toHaveBeenCalled()
    await act(async () => {
      release()
      await first
    })
    let after: unknown
    await act(async () => {
      after = await result.current.addTags([item("y")], ["t"])
    })
    expect(after).toEqual({ failed: 0 })
  })

  it("処理が失敗で終わっても isRunning は戻り、次の操作を受ける", async () => {
    state.deleteItem.mockRejectedValue(new Error("boom"))
    const { result } = renderHook(() => useBulkItemActions())
    await act(async () => {
      await result.current.deleteItems(["a", "b"])
    })
    expect(result.current.isRunning).toBe(false)
    state.deleteItem.mockResolvedValue(undefined)
    let res: unknown
    await act(async () => {
      res = await result.current.deleteItems(["a"])
    })
    expect(res).toEqual({ failed: 0 })
  })

  it("空の選択を渡しても何も呼ばず、失敗 0 で返す", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    let del: unknown
    let tag: unknown
    await act(async () => {
      del = await result.current.deleteItems([])
      tag = await result.current.addTags([], ["t"])
    })
    expect(del).toEqual({ failed: 0 })
    expect(tag).toEqual({ failed: 0 })
    expect(state.deleteItem).not.toHaveBeenCalled()
    expect(state.updateItem).not.toHaveBeenCalled()
  })
})

describe("useBulkItemActions: 一部失敗（壊しにいく側）", () => {
  it("全件の削除が失敗したら全件を失敗と数え、例外は外に出さない", async () => {
    state.deleteItem.mockRejectedValue(new Error("500"))
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.deleteItems(["a", "b", "c"])
    })
    expect(res).toEqual({ failed: 3 })
    expect(state.deleteItem).toHaveBeenCalledTimes(3)
  })

  it("削除が同期的に throw しても（Promise にならない例外）失敗と数えて続ける", async () => {
    state.deleteItem.mockImplementation(() => {
      throw new Error("sync boom")
    })
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.deleteItems(["a", "b"])
    })
    expect(res).toEqual({ failed: 2 })
    expect(result.current.isRunning).toBe(false)
  })

  it("429 や 401 のような応答でも、残りの商品へ進む", async () => {
    state.updateItem.mockImplementation(async ({ id }: { id: string }) => {
      if (id === "a") throw Object.assign(new Error("Too Many Requests"), { data: { httpStatus: 429 } })
      if (id === "b") throw Object.assign(new Error("UNAUTHORIZED"), { data: { httpStatus: 401 } })
      return { id }
    })
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addTags([item("a"), item("b"), item("c")], ["t"])
    })
    expect(res).toEqual({ failed: 2 })
    expect(state.updateItem.mock.calls.map((c) => c[0].id)).toEqual(["a", "b", "c"])
  })

})

describe("useBulkItemActions: タグの上限 50（壊しにいく側）", () => {
  it("49 個 + 新しい 1 個 = 50 個は書く", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addTags([item("a", tagIds("t", 49))], ["new"])
    })
    expect(res).toEqual({ failed: 0 })
    expect(state.updateItem.mock.calls[0][0].tagIds).toHaveLength(50)
  })

  it("49 個 + 新しい 2 個 = 51 個は、1 個も書かずに失敗と数える", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addTags([item("a", tagIds("t", 49))], ["n1", "n2"])
    })
    expect(res).toEqual({ failed: 1 })
    expect(state.updateItem).not.toHaveBeenCalled()
  })

  it("50 個ついた商品に、もうついているタグだけをつけても、失敗にならず書きもしない", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addTags([item("a", tagIds("t", 50))], ["t3", "t7"])
    })
    expect(res).toEqual({ failed: 0 })
    expect(state.updateItem).not.toHaveBeenCalled()
  })

  it("渡すタグに重複があっても 1 個と数える（49 個 + [n, n] は 50 個で書く）", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addTags([item("a", tagIds("t", 49))], ["n", "n"])
    })
    expect(res).toEqual({ failed: 0 })
    expect(state.updateItem.mock.calls[0][0].tagIds).toHaveLength(50)
  })

  it("上限を超える商品があっても、ほかの商品は書き、順番に 1 件ずつ進む", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addTags([item("a", tagIds("t", 50)), item("b"), item("c", tagIds("u", 50))], ["n"])
    })
    expect(res).toEqual({ failed: 2 })
    expect(state.updateItem.mock.calls.map((c) => c[0].id)).toEqual(["b"])
  })

  it("タグを 1 つも選ばずに呼んでも、何も書かず失敗にもしない", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addTags([item("a"), item("b")], [])
    })
    expect(res).toEqual({ failed: 0 })
    expect(state.updateItem).not.toHaveBeenCalled()
  })

  it("渡した BulkItem の tagIds 配列を書き換えない", async () => {
    const original = item("a", ["t1"])
    const { result } = renderHook(() => useBulkItemActions())
    await act(async () => {
      await result.current.addTags([original], ["n"])
    })
    expect(original.tagIds).toEqual(["t1"])
  })
})
