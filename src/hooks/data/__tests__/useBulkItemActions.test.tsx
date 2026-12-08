import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import { ShoppingMemosDB, db as guestDb, type SyncQueueItem } from "@/lib/db"
import { createClock } from "@/infrastructure/local/clock"
import * as catalogRepository from "@/infrastructure/local/catalogRepository"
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
      getTags: { invalidate: vi.fn(), fetch: (...args: unknown[]) => state.fetchTags(...args) },
    },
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
  vi.spyOn(console, "error").mockImplementation(() => {})
  await guestDb.items.clear()
  await guestDb.tags.clear()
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
      { name: "牛乳", quantity: 2, memo: "低脂肪", tagIds: [], groupId: GROUP },
      { name: "商品b", quantity: 1, memo: undefined, tagIds: [], groupId: GROUP },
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
