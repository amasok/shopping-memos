import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import { db as guestDb } from "@/lib/db"

/**
 * 壊しにいく側: 一括の操作の二重実行・一部失敗・移動の順序・タグの上限・タグの名前の対応（#256）
 * モックの形は useBulkItemActions.test.tsx と同じ
 */
const state = vi.hoisted(() => ({
  user: null as null | { id: string },
  isMergeCompleted: false,
  calls: [] as string[],
  createItem: vi.fn(),
  updateItem: vi.fn(),
  deleteItem: vi.fn(),
  createTag: vi.fn(),
  fetchTags: vi.fn(),
}))

vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: state.user, isLoading: false }) }))
vi.mock("@/contexts/GroupContext", () => ({ useGroup: () => ({ selectedGroupId: undefined }) }))
vi.mock("@/contexts/DataMergeContext", () => ({ useDataMerge: () => ({ isMergeCompleted: state.isMergeCompleted }) }))
vi.mock("@/contexts/SyncContext", () => ({
  useSync: () => ({ engine: null, requestSync: vi.fn(), lastSyncAt: new Date() }),
}))
vi.mock("@/lib/featureFlags", () => ({ isLocalFirstEnabled: () => false }))
vi.mock("@/lib/db/provider", () => ({ useDB: () => ({ isReady: true }) }))
vi.mock("@/lib/db/userDb", () => ({ getUserDb: () => null }))
vi.mock("@/infrastructure/trpc/client", () => {
  const mutation = (fn: (...args: unknown[]) => unknown) => ({
    useMutation: () => ({ mutateAsync: (...args: unknown[]) => fn(...args), isPending: false }),
  })
  const utils = {
    catalog: {
      getItems: { invalidate: vi.fn() },
      getTags: { invalidate: vi.fn(), fetch: (...args: unknown[]) => state.fetchTags(...args) },
    },
    shopping: { getList: { invalidate: vi.fn() }, getLists: { invalidate: vi.fn() } },
  }
  return {
    trpc: {
      useUtils: () => utils,
      catalog: {
        createItem: mutation((...a) => state.createItem(...a)),
        updateItem: mutation((...a) => state.updateItem(...a)),
        deleteItem: mutation((...a) => state.deleteItem(...a)),
        createTag: mutation((...a) => state.createTag(...a)),
        updateTag: mutation(vi.fn()),
        deleteTag: mutation(vi.fn()),
      },
      // useListMutations が使う（#293）
      shopping: new Proxy({}, { get: () => mutation(vi.fn()) }),
    },
  }
})

import { useBulkItemActions } from "../useBulkItemActions"

const GROUP = "22222222-2222-4222-8222-222222222222"
const item = (id: string, tagIds: string[] = [], extra: Partial<{ name: string; quantity: number; memo: string }> = {}) => ({
  id,
  name: extra.name ?? `商品${id}`,
  quantity: extra.quantity ?? 1,
  memo: extra.memo,
  tagIds,
})
const tagIds = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`)

beforeEach(async () => {
  state.user = { id: "u1" }
  state.isMergeCompleted = true
  state.calls = []
  state.createItem.mockReset().mockImplementation(async (input: { name: string }) => {
    state.calls.push(`create:${input.name}`)
    return { id: `new-${input.name}` }
  })
  state.updateItem.mockReset().mockImplementation(async (input: { id: string }) => ({ id: input.id }))
  state.deleteItem.mockReset().mockImplementation(async (input: { id: string }) => {
    state.calls.push(`delete:${input.id}`)
    return { success: true }
  })
  state.createTag.mockReset().mockImplementation(async (input: { name: string }) => ({ id: `new-tag-${input.name}` }))
  state.fetchTags.mockReset().mockResolvedValue([])
  vi.spyOn(console, "error").mockImplementation(() => {})
  await guestDb.items.clear()
  await guestDb.tags.clear()
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe("useBulkItemActions: 二重実行（壊しにいく側）", () => {
  it("削除の処理中に移動・タグ付けを呼んでも null で何もせず、終わったあとは次の操作を受ける", async () => {
    let release!: () => void
    state.deleteItem.mockImplementationOnce(() => new Promise((r) => (release = () => r({ success: true }))))
    const { result } = renderHook(() => useBulkItemActions())
    let first!: Promise<unknown>
    let move: unknown
    let tag: unknown
    await act(async () => {
      first = result.current.deleteItems(["a"])
      move = await result.current.moveItems([item("x")], { sourceTags: [], targetGroupId: GROUP })
      tag = await result.current.addTags([item("y")], ["t"])
    })
    expect(move).toBeNull()
    expect(tag).toBeNull()
    expect(state.fetchTags).not.toHaveBeenCalled()
    expect(state.createItem).not.toHaveBeenCalled()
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

  it("移動の処理中に移動をもう一度呼んでも、移動先に二重に作らない", async () => {
    let release!: () => void
    state.createItem.mockImplementationOnce(
      () => new Promise((r) => (release = () => r({ id: "n" })))
    )
    const { result } = renderHook(() => useBulkItemActions())
    let first!: Promise<unknown>
    let second: unknown
    await act(async () => {
      first = result.current.moveItems([item("a")], { sourceTags: [], targetGroupId: GROUP })
      second = await result.current.moveItems([item("a")], { sourceTags: [], targetGroupId: GROUP })
    })
    expect(second).toBeNull()
    await act(async () => {
      release()
      await first
    })
    expect(state.createItem).toHaveBeenCalledTimes(1)
    expect(state.deleteItem).toHaveBeenCalledTimes(1)
  })

  it("処理が失敗で終わっても isRunning は戻り、次の操作を受ける", async () => {
    state.deleteItem.mockRejectedValue(new Error("boom"))
    const { result } = renderHook(() => useBulkItemActions())
    await act(async () => {
      await result.current.deleteItems(["a", "b"])
    })
    expect(result.current.isRunning).toBe(false)
    state.deleteItem.mockResolvedValue({ success: true })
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

  it("移動で作成も削除も混ざって失敗しても、失敗と取り残しを別々に数える", async () => {
    state.createItem.mockImplementation(async (input: { name: string }) => {
      if (input.name === "商品a") throw new Error("create fail")
      state.calls.push(`create:${input.name}`)
      return { id: "n" }
    })
    state.deleteItem.mockImplementation(async ({ id }: { id: string }) => {
      if (id === "b") throw new Error("delete fail")
      state.calls.push(`delete:${id}`)
      return { success: true }
    })
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.moveItems([item("a"), item("b"), item("c")], { sourceTags: [], targetGroupId: GROUP })
    })
    expect(res).toEqual({ failed: 1, leftBehind: 1 })
    expect(state.calls).toEqual(["create:商品b", "create:商品c", "delete:c"])
    expect(state.calls).not.toContain("delete:a")
  })
})

describe("useBulkItemActions: 移動の順序（壊しにいく側）", () => {
  it("1 件ごとに『移動先に作る → 元を消す』の順で、次の商品はそのあとに始める", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    await act(async () => {
      await result.current.moveItems([item("a"), item("b"), item("c")], { sourceTags: [], targetGroupId: GROUP })
    })
    expect(state.calls).toEqual(["create:商品a", "delete:a", "create:商品b", "delete:b", "create:商品c", "delete:c"])
  })

  it("作成が終わる前に元を消さない（作成を待っている間に delete は呼ばれない）", async () => {
    let release!: () => void
    state.createItem.mockImplementationOnce(() => new Promise((r) => (release = () => r({ id: "n" }))))
    const { result } = renderHook(() => useBulkItemActions())
    let run!: Promise<unknown>
    await act(async () => {
      run = result.current.moveItems([item("a")], { sourceTags: [], targetGroupId: GROUP })
      await Promise.resolve()
    })
    expect(state.deleteItem).not.toHaveBeenCalled()
    await act(async () => {
      release()
      await run
    })
    expect(state.deleteItem).toHaveBeenCalledTimes(1)
  })

  it("移動先のタグを読めないときは、作成も削除もしない", async () => {
    state.fetchTags.mockRejectedValue(new Error("offline"))
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.moveItems([item("a"), item("b")], { sourceTags: [], targetGroupId: GROUP })
    })
    expect(res).toEqual({ failed: 2, leftBehind: 0 })
    expect(state.createItem).not.toHaveBeenCalled()
    expect(state.deleteItem).not.toHaveBeenCalled()
  })

  it("移動先に作る商品に、元の id を渡さない（同じ id で上書きしない。#277 からは新しく採番した id を渡す）", async () => {
    const SOURCE = "11111111-1111-4111-8111-111111111111"
    const { result } = renderHook(() => useBulkItemActions())
    await act(async () => {
      await result.current.moveItems([item(SOURCE)], { sourceTags: [], targetGroupId: GROUP })
    })
    const { id } = state.createItem.mock.calls[0][0]
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(id).not.toBe(SOURCE)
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

describe("useBulkItemActions: タグの名前の対応（壊しにいく側）", () => {
  const sourceTags = [
    { id: "s1", name: "野菜" },
    { id: "s2", name: "野菜" },
    { id: "s3", name: "冷凍" },
    { id: "s4", name: " 野菜" },
  ]

  it("移動元に同じ名前のタグが 2 つあっても、移動先では 1 つにまとまる", async () => {
    state.fetchTags.mockResolvedValue([{ id: "g-veg", name: "野菜" }])
    const { result } = renderHook(() => useBulkItemActions())
    await act(async () => {
      await result.current.moveItems([item("a", ["s1", "s2"])], { sourceTags, targetGroupId: GROUP })
    })
    expect(state.createItem.mock.calls[0][0].tagIds).toEqual(["g-veg"])
    expect(state.createTag).not.toHaveBeenCalled()
  })

  it("移動元の一覧にないタグ（消えたタグ）は、移動先に作らず落として移す", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.moveItems([item("a", ["ghost", "s3"])], { sourceTags, targetGroupId: GROUP })
    })
    expect(res).toEqual({ failed: 0, leftBehind: 0 })
    expect(state.createTag.mock.calls.map((c) => c[0].name)).toEqual(["冷凍"])
    expect(state.createItem.mock.calls[0][0].tagIds).toEqual(["new-tag-冷凍"])
  })

  it("名前が前後の空白だけ違うタグは別のタグとして扱う（取り違えない）", async () => {
    state.fetchTags.mockResolvedValue([{ id: "g-veg", name: "野菜" }])
    const { result } = renderHook(() => useBulkItemActions())
    await act(async () => {
      await result.current.moveItems([item("a", ["s4"])], { sourceTags, targetGroupId: GROUP })
    })
    expect(state.createTag.mock.calls.map((c) => c[0].name)).toEqual([" 野菜"])
  })

  it("タグ作成が名前ごとに 1 回だけで、作れた名前の商品は移り、作れなかった名前の商品だけ残る", async () => {
    state.createTag.mockImplementation(async (input: { name: string }) => {
      if (input.name === "冷凍") throw new Error("boom")
      return { id: `new-tag-${input.name}` }
    })
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.moveItems(
        [item("a", ["s1"]), item("b", ["s3"]), item("c", ["s3", "s1"]), item("d", ["s2"])],
        { sourceTags, targetGroupId: GROUP }
      )
    })
    expect(state.createTag).toHaveBeenCalledTimes(2)
    expect(res).toEqual({ failed: 2, leftBehind: 0 })
    expect(state.deleteItem.mock.calls.map((c) => c[0].id)).toEqual(["a", "d"])
  })

  it("移動先のタグの一覧にない移動元のタグ ID を持つ商品でも、タグなしの商品は影響を受けない", async () => {
    state.createTag.mockRejectedValue(new Error("boom"))
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.moveItems([item("a"), item("b", ["s3"])], { sourceTags, targetGroupId: GROUP })
    })
    expect(res).toEqual({ failed: 1, leftBehind: 0 })
    expect(state.deleteItem.mock.calls.map((c) => c[0].id)).toEqual(["a"])
  })
})
