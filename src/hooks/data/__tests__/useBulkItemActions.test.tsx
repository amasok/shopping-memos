import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import { ShoppingMemosDB, db as guestDb, type SyncQueueItem } from "@/lib/db"
import { createClock } from "@/infrastructure/local/clock"
import * as catalogRepository from "@/infrastructure/local/catalogRepository"
import * as shoppingRepository from "@/infrastructure/local/shoppingRepository"
import type { LocalStore } from "@/infrastructure/local/repository"

/**
 * 選んだ商品の一括の操作（#256。catalog「選んだ商品の削除」「…のグループの移動」「…へのタグの一括付け」「一括の操作の一部の失敗」「一括の操作の処理中」）
 *
 * コンテキストと tRPC をモックし、本物の useItemMutations・useTagMutations を通す。
 * ゲストはゲスト DB（fake-indexeddb）、ローカルファーストはテスト用のユーザー DB に書く
 */
const state = vi.hoisted(() => ({
  user: null as null | { id: string },
  isMergeCompleted: false,
  localFirst: false,
  engine: null as null | { getClock: () => unknown },
  userDb: null as unknown,
  createItem: vi.fn(),
  updateItem: vi.fn(),
  deleteItem: vi.fn(),
  createTag: vi.fn(),
  fetchTags: vi.fn(),
  fetchItem: vi.fn(),
  addItemToList: vi.fn(),
}))

vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: state.user, isLoading: false }) }))
vi.mock("@/contexts/GroupContext", () => ({ useGroup: () => ({ selectedGroupId: undefined }) }))
vi.mock("@/contexts/DataMergeContext", () => ({ useDataMerge: () => ({ isMergeCompleted: state.isMergeCompleted }) }))
vi.mock("@/contexts/SyncContext", () => ({
  useSync: () => ({ engine: state.engine, requestSync: vi.fn(), lastSyncAt: new Date() }),
}))
vi.mock("@/lib/featureFlags", () => ({ isLocalFirstEnabled: () => state.localFirst }))
vi.mock("@/lib/db/provider", () => ({ useDB: () => ({ isReady: true }) }))
vi.mock("@/lib/db/userDb", () => ({ getUserDb: () => state.userDb }))
vi.mock("@/infrastructure/trpc/client", () => {
  const mutation = (fn: (...args: unknown[]) => unknown) => ({
    useMutation: () => ({ mutateAsync: (...args: unknown[]) => fn(...args), isPending: false }),
  })
  const utils = {
    catalog: {
      getItems: { invalidate: vi.fn() },
      getItem: { fetch: (...args: unknown[]) => state.fetchItem(...args) },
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
      // useListMutations が使う。リストへの追加だけを state で見る（#293）
      shopping: new Proxy(
        {},
        {
          get: (_target, name) =>
            name === "addItemToList" ? mutation((...a) => state.addItemToList(...a)) : mutation(vi.fn()),
        }
      ),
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

/** tRPC のクライアントのエラー（data.code だけを持つ） */
function trpcError(code: string) {
  return Object.assign(new Error(code), { data: { code } })
}

function asServer() {
  state.user = { id: "u1" }
  state.isMergeCompleted = true
  state.localFirst = false
}

beforeEach(async () => {
  state.user = null
  state.isMergeCompleted = false
  state.localFirst = false
  state.engine = null
  state.userDb = null
  state.createItem.mockReset().mockImplementation(async (input: { name: string }) => ({ id: `new-${input.name}` }))
  state.updateItem.mockReset().mockImplementation(async (input: { id: string }) => ({ id: input.id }))
  state.deleteItem.mockReset().mockResolvedValue({ success: true })
  state.createTag.mockReset().mockImplementation(async (input: { name: string }) => ({ id: `new-tag-${input.name}` }))
  state.fetchTags.mockReset().mockResolvedValue([])
  state.fetchItem.mockReset().mockRejectedValue(trpcError("NOT_FOUND"))
  state.addItemToList.mockReset().mockResolvedValue({ id: "li" })
  vi.spyOn(console, "error").mockImplementation(() => {})
  await guestDb.items.clear()
  await guestDb.tags.clear()
  await guestDb.lists.clear()
  await guestDb.listItems.clear()
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe("一括の削除（サーバーファースト）", () => {
  beforeEach(asServer)

  it("確認してから選んだ商品を削除する: 選んだ順に 1 件ずつ消す", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.deleteItems(["a", "b"])
    })
    expect(state.deleteItem.mock.calls.map((c) => c[0])).toEqual([{ id: "a" }, { id: "b" }])
    expect(res).toEqual({ failed: 0 })
    expect(result.current.isRunning).toBe(false)
  })

  it("一部の商品の削除に失敗しても残りを消して件数を返す", async () => {
    state.deleteItem.mockImplementation(async ({ id }: { id: string }) => {
      if (id === "b") throw new Error("boom")
      return { success: true }
    })
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.deleteItems(["a", "b", "c"])
    })
    expect(state.deleteItem.mock.calls.map((c) => c[0].id)).toEqual(["a", "b", "c"])
    expect(res).toEqual({ failed: 1 })
  })

  it("処理中は削除するを二度押しても 1 回だけ消す", async () => {
    let release!: () => void
    state.deleteItem.mockImplementationOnce(() => new Promise((r) => (release = () => r({ success: true }))))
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
    expect(state.deleteItem.mock.calls.map((c) => c[0].id)).toEqual(["a", "b"])
    expect(state.updateItem).not.toHaveBeenCalled()
    expect(result.current.isRunning).toBe(false)
  })
})

describe("タグの一括付け（サーバーファースト）", () => {
  beforeEach(asServer)

  it("選んだ商品にタグをまとめてつけ、もとのタグも残す。名前・数量・メモは送らない", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addTags([item("a", ["x"], { memo: "メモ", quantity: 3 }), item("b")], ["t"])
    })
    expect(state.updateItem.mock.calls.map((c) => c[0])).toEqual([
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
    expect(state.updateItem.mock.calls.map((c) => c[0])).toEqual([{ id: "b", tagIds: ["t"] }])
  })

  it("タグが上限を超える商品には書かずに失敗と数える", async () => {
    const full = Array.from({ length: 50 }, (_, i) => `full-${i}`)
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addTags([item("a", full), item("b")], ["t"])
    })
    expect(state.updateItem.mock.calls.map((c) => c[0].id)).toEqual(["b"])
    expect(res).toEqual({ failed: 1 })
  })

  it("上限ちょうどになる商品は書く", async () => {
    const tags49 = Array.from({ length: 49 }, (_, i) => `x-${i}`)
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addTags([item("a", tags49)], ["t"])
    })
    expect(state.updateItem).toHaveBeenCalledTimes(1)
    expect(res).toEqual({ failed: 0 })
  })

  it("一部の商品のタグ付けに失敗したら件数を返し、残りは続ける", async () => {
    state.updateItem.mockImplementation(async ({ id }: { id: string }) => {
      if (id === "a") throw new Error("boom")
      return { id }
    })
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addTags([item("a"), item("b")], ["t"])
    })
    expect(state.updateItem.mock.calls.map((c) => c[0].id)).toEqual(["a", "b"])
    expect(res).toEqual({ failed: 1 })
  })
})

describe("グループの移動（サーバーファースト）", () => {
  beforeEach(asServer)
  const sourceTags = [
    { id: "s-veg", name: "野菜" },
    { id: "s-frozen", name: "冷凍" },
  ]

  it("選んだ商品を別のグループに移す: 同じ名前・数量・メモで作ってから元を消す", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    expect(result.current.canMove).toBe(true)
    let res: unknown
    await act(async () => {
      res = await result.current.moveItems([item("a", [], { name: "牛乳", quantity: 2, memo: "低脂肪" }), item("b")], {
        sourceTags,
        targetGroupId: GROUP,
      })
    })
    // キャッシュを使わずに読む
    expect(state.fetchTags).toHaveBeenCalledWith({ groupId: GROUP }, { staleTime: 0 })
    expect(state.createItem.mock.calls.map((c) => c[0])).toEqual([
      { id: expect.any(String), name: "牛乳", quantity: 2, memo: "低脂肪", tagIds: [], groupId: GROUP },
      { id: expect.any(String), name: "商品b", quantity: 1, memo: undefined, tagIds: [], groupId: GROUP },
    ])
    expect(state.deleteItem.mock.calls.map((c) => c[0].id)).toEqual(["a", "b"])
    expect(res).toEqual({ failed: 0, leftBehind: 0 })
  })

  it("個人へ移すときは、個人のタグを読み、グループなしで作る", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    await act(async () => {
      await result.current.moveItems([item("a")], { sourceTags, targetGroupId: undefined })
    })
    expect(state.fetchTags).toHaveBeenCalledWith({ groupId: null }, { staleTime: 0 })
    expect(state.createItem.mock.calls[0][0].groupId).toBeUndefined()
  })

  it("移動先の同じ名前のタグにつけ替える", async () => {
    state.fetchTags.mockResolvedValue([{ id: "g-veg", name: "野菜" }])
    const { result } = renderHook(() => useBulkItemActions())
    await act(async () => {
      await result.current.moveItems([item("a", ["s-veg"])], { sourceTags, targetGroupId: GROUP })
    })
    expect(state.createTag).not.toHaveBeenCalled()
    expect(state.createItem.mock.calls[0][0].tagIds).toEqual(["g-veg"])
  })

  it("移動先にないタグは移動先に 1 つだけ作って、両方の商品につける", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    await act(async () => {
      await result.current.moveItems([item("a", ["s-frozen"]), item("b", ["s-frozen"])], { sourceTags, targetGroupId: GROUP })
    })
    expect(state.createTag.mock.calls.map((c) => c[0])).toEqual([{ name: "冷凍", groupId: GROUP }])
    expect(state.createItem.mock.calls.map((c) => c[0].tagIds)).toEqual([["new-tag-冷凍"], ["new-tag-冷凍"]])
  })

  it("移動先に作れなかった商品は元から消さない", async () => {
    state.createItem.mockImplementation(async (input: { name: string }) => {
      if (input.name === "商品a") throw new Error("boom")
      return { id: "new" }
    })
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.moveItems([item("a"), item("b")], { sourceTags, targetGroupId: GROUP })
    })
    expect(state.deleteItem.mock.calls.map((c) => c[0].id)).toEqual(["b"])
    expect(res).toEqual({ failed: 1, leftBehind: 0 })
  })

  it("移動先にタグを作れなかったらそのタグを持つ商品は移さない", async () => {
    state.createTag.mockRejectedValue(new Error("boom"))
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.moveItems([item("a", ["s-frozen"]), item("b")], { sourceTags, targetGroupId: GROUP })
    })
    expect(state.createItem.mock.calls.map((c) => c[0].name)).toEqual(["商品b"])
    expect(state.deleteItem.mock.calls.map((c) => c[0].id)).toEqual(["b"])
    expect(res).toEqual({ failed: 1, leftBehind: 0 })
  })

  it("移動先にできて元を消せなかったら、別に数える", async () => {
    state.deleteItem.mockRejectedValue(new Error("boom"))
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.moveItems([item("a")], { sourceTags, targetGroupId: GROUP })
    })
    expect(state.createItem).toHaveBeenCalledTimes(1)
    expect(res).toEqual({ failed: 0, leftBehind: 1 })
  })

  it("移動先のタグを読めなければ、何も移さずすべて失敗と数える", async () => {
    state.fetchTags.mockRejectedValue(new Error("offline"))
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.moveItems([item("a"), item("b")], { sourceTags, targetGroupId: GROUP })
    })
    expect(state.createItem).not.toHaveBeenCalled()
    expect(state.deleteItem).not.toHaveBeenCalled()
    expect(res).toEqual({ failed: 2, leftBehind: 0 })
  })
})

describe("グループの移動のやり直し（#277。作成のレスポンスだけが届かない）", () => {
  beforeEach(asServer)
  const sourceTags: { id: string; name: string }[] = []
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

  /** サーバーの商品（ID → グループ）。使用済みの ID の作成は CONFLICT にする（サーバーと同じ） */
  let server: Map<string, string | undefined>
  beforeEach(() => {
    server = new Map()
    state.createItem.mockImplementation(async (input: { id: string; groupId?: string }) => {
      if (server.has(input.id)) throw trpcError("CONFLICT")
      server.set(input.id, input.groupId)
      return { id: input.id }
    })
    state.fetchItem.mockImplementation(async ({ id }: { id: string }) => {
      if (!server.has(id)) throw trpcError("NOT_FOUND")
      return { id, groupId: server.get(id) ?? null }
    })
  })

  /** 1 回目の作成だけ、サーバーに作ったあとでレスポンスを落とす */
  function loseFirstResponse() {
    const create = state.createItem.getMockImplementation()!
    state.createItem.mockImplementationOnce(async (input: unknown) => {
      await create(input)
      throw new Error("timeout")
    })
  }

  async function move(result: { current: ReturnType<typeof useBulkItemActions> }, items: ReturnType<typeof item>[], target: { groupId: string | undefined } = { groupId: GROUP }) {
    let res: unknown
    await act(async () => {
      res = await result.current.moveItems(items, { sourceTags, targetGroupId: target.groupId })
    })
    return res
  }

  it("作成はできたがレスポンスが届かなかったら、元を残して失敗と数え、押し直すと移動先に 1 つだけ残して元を消す", async () => {
    loseFirstResponse()
    const { result } = renderHook(() => useBulkItemActions())

    expect(await move(result, [item("a")])).toEqual({ failed: 1, leftBehind: 0 })
    expect(state.deleteItem).not.toHaveBeenCalled()
    expect(server.size).toBe(1)

    expect(await move(result, [item("a")])).toEqual({ failed: 0, leftBehind: 0 })
    // 移動先には 1 つだけ（同じ ID で作り直そうとして CONFLICT になり、できているのを確かめた）
    expect(server.size).toBe(1)
    const [first, second] = state.createItem.mock.calls.map((c) => c[0].id)
    expect(first).toMatch(UUID)
    expect(second).toBe(first)
    expect(state.fetchItem).toHaveBeenCalledWith({ id: first }, { staleTime: 0 })
    expect(state.deleteItem.mock.calls.map((c) => c[0].id)).toEqual(["a"])
  })

  it("個人へ移すときも、押し直しで二重に作らない", async () => {
    loseFirstResponse()
    const { result } = renderHook(() => useBulkItemActions())
    await move(result, [item("a")], { groupId: undefined })
    expect(await move(result, [item("a")], { groupId: undefined })).toEqual({ failed: 0, leftBehind: 0 })
    expect(server.size).toBe(1)
    expect([...server.values()]).toEqual([undefined])
    expect(state.deleteItem.mock.calls.map((c) => c[0].id)).toEqual(["a"])
  })

  it("商品ごとに別の ID を使い、元を消せたあとは次の移動で新しい ID を使う", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    await move(result, [item("a"), item("b")])
    const [a, b] = state.createItem.mock.calls.map((c) => c[0].id)
    expect(a).not.toBe(b)
    // 同じ商品を（戻ってきたなどで）また移すときは、新しい ID で作る
    await move(result, [item("a")])
    expect(state.createItem.mock.calls[2][0].id).not.toBe(a)
    expect(server.size).toBe(3)
  })

  it("移動先を変えて移し直すときは、別の ID で作る", async () => {
    state.createItem.mockRejectedValueOnce(new Error("boom"))
    const { result } = renderHook(() => useBulkItemActions())
    await move(result, [item("a")])
    await move(result, [item("a")], { groupId: undefined })
    const [first, second] = state.createItem.mock.calls.map((c) => c[0].id)
    expect(second).not.toBe(first)
  })

  it("元を消せずに残ったあとの押し直しでも、移動先に作り直さずに元を消す", async () => {
    state.deleteItem.mockRejectedValueOnce(new Error("boom"))
    const { result } = renderHook(() => useBulkItemActions())
    expect(await move(result, [item("a")])).toEqual({ failed: 0, leftBehind: 1 })
    expect(await move(result, [item("a")])).toEqual({ failed: 0, leftBehind: 0 })
    expect(server.size).toBe(1)
    expect(state.deleteItem.mock.calls.map((c) => c[0].id)).toEqual(["a", "a"])
  })

  it("使用済みの ID がほかのスコープの商品なら、元を消さずに失敗と数え、次は別の ID で作る", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    state.createItem.mockImplementationOnce(async (input: { id: string }) => {
      server.set(input.id, "33333333-3333-4333-8333-333333333333")
      throw trpcError("CONFLICT")
    })
    expect(await move(result, [item("a")])).toEqual({ failed: 1, leftBehind: 0 })
    expect(state.deleteItem).not.toHaveBeenCalled()

    expect(await move(result, [item("a")])).toEqual({ failed: 0, leftBehind: 0 })
    const [first, second] = state.createItem.mock.calls.map((c) => c[0].id)
    expect(second).not.toBe(first)
    expect(server.get(second)).toBe(GROUP)
  })

  it("使用済みの ID の商品を読めない（ほかの人の商品）なら、元を消さずに失敗と数える", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    state.createItem.mockRejectedValueOnce(trpcError("CONFLICT"))
    state.fetchItem.mockRejectedValueOnce(trpcError("FORBIDDEN"))
    expect(await move(result, [item("a")])).toEqual({ failed: 1, leftBehind: 0 })
    expect(state.deleteItem).not.toHaveBeenCalled()
    await move(result, [item("a")])
    const [first, second] = state.createItem.mock.calls.map((c) => c[0].id)
    expect(second).not.toBe(first)
  })

  it("できているかを確かめられなければ、元を消さずに失敗と数え、次も同じ ID で試す", async () => {
    loseFirstResponse()
    const { result } = renderHook(() => useBulkItemActions())
    await move(result, [item("a")])
    state.fetchItem.mockRejectedValueOnce(new Error("offline"))
    expect(await move(result, [item("a")])).toEqual({ failed: 1, leftBehind: 0 })
    expect(state.deleteItem).not.toHaveBeenCalled()

    expect(await move(result, [item("a")])).toEqual({ failed: 0, leftBehind: 0 })
    expect(new Set(state.createItem.mock.calls.map((c) => c[0].id)).size).toBe(1)
    expect(server.size).toBe(1)
  })

  it("CONFLICT でない失敗では、できているかを確かめずに失敗と数える", async () => {
    state.createItem.mockRejectedValueOnce(trpcError("FORBIDDEN"))
    const { result } = renderHook(() => useBulkItemActions())
    expect(await move(result, [item("a")])).toEqual({ failed: 1, leftBehind: 0 })
    expect(state.fetchItem).not.toHaveBeenCalled()
  })
})

describe("選んだ商品のリストへの追加（サーバーファースト。#293）", () => {
  beforeEach(asServer)

  it("選んだ商品を選んだリストに追加する: 選んだ順に 1 件ずつ addItemToList を呼ぶ", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addToList("L", ["a", "b"])
    })
    expect(state.addItemToList.mock.calls.map((c) => c[0])).toEqual([
      { listId: "L", itemId: "a" },
      { listId: "L", itemId: "b" },
    ])
    expect(res).toEqual({ done: ["a", "b"], failed: false })
    expect(result.current.isRunning).toBe(false)
  })

  it("リストへの追加が途中で失敗するとそこで止め、足せた商品だけを返す", async () => {
    state.addItemToList.mockImplementation(async ({ itemId }: { itemId: string }) => {
      if (itemId === "b") throw new Error("boom")
      return { id: "li" }
    })
    const { result } = renderHook(() => useBulkItemActions())
    let res: unknown
    await act(async () => {
      res = await result.current.addToList("L", ["a", "b", "c"])
    })
    expect(state.addItemToList.mock.calls.map((c) => c[0].itemId)).toEqual(["a", "b"])
    expect(res).toEqual({ done: ["a"], failed: true })
  })

  it("処理中はリストに追加を二度押しても 1 回だけ足す", async () => {
    let release!: () => void
    state.addItemToList.mockImplementationOnce(() => new Promise((r) => (release = () => r({ id: "li" }))))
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
    expect(state.addItemToList).toHaveBeenCalledTimes(1)
    expect(state.deleteItem).not.toHaveBeenCalled()
  })
})

describe("ゲスト（端末の DB）", () => {
  const guestStore = (): LocalStore => ({ db: guestDb, clock: createClock(0), queue: false })

  it("ゲストにはグループの移動を出さず、呼ばれても何も移さない", async () => {
    const { result } = renderHook(() => useBulkItemActions())
    expect(result.current.canMove).toBe(false)
    let res: unknown
    await act(async () => {
      res = await result.current.moveItems([item("a")], { sourceTags: [], targetGroupId: GROUP })
    })
    expect(res).toEqual({ failed: 1, leftBehind: 0 })
    expect(state.fetchTags).not.toHaveBeenCalled()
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
    state.localFirst = true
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
    expect(result.current.canMove).toBe(false)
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
    expect(state.addItemToList).not.toHaveBeenCalled()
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
