import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderHook, waitFor } from "@testing-library/react"
import { ShoppingMemosDB } from "@/lib/db"

/** useItems の includeInActiveLists (#263): サーバーへの問い合わせの入力と、端末の DB の再取得 */
const s = vi.hoisted(() => ({
  source: {} as Record<string, unknown>,
  serverData: [] as unknown[],
  getItemsQuery: vi.fn(),
}))

vi.mock("../useCatalogSource", () => ({ useCatalogSource: () => s.source }))
vi.mock("@/infrastructure/trpc/client", () => ({
  trpc: {
    catalog: {
      getItems: {
        useQuery: (input: unknown, opts: unknown) => {
          s.getItemsQuery(input, opts)
          return { data: s.serverData, isLoading: false, error: null, refetch: vi.fn() }
        },
      },
    },
  },
}))

import { useItems } from "../useItems"

const serverItem = (id: string, over: Record<string, unknown> = {}) => ({
  id, name: id, quantity: 1, memo: null, groupId: null, purchasedAt: null, tags: [{ id: "t1", name: "x" }],
  createdAt: new Date(), updatedAt: new Date(), ...over,
})
const lastInput = () => s.getItemsQuery.mock.calls.at(-1)![0]

beforeEach(() => {
  s.getItemsQuery.mockReset()
  s.serverData = []
  s.source = { mode: "server", store: null, awaitingFirstSync: false, isAuthLoading: false, selectedGroupId: undefined }
})
afterEach(() => vi.clearAllMocks())

describe("useItems: サーバーへの問い合わせの入力", () => {
  it("既定では includeInActiveLists を送らない (キーごと無い)", () => {
    renderHook(() => useItems())
    expect(Object.keys(lastInput())).not.toContain("includeInActiveLists")
    expect(lastInput()).toMatchObject({ groupId: null, includePurchased: false })
  })

  it("false を明示しても送らない", () => {
    renderHook(() => useItems({ includeInActiveLists: false }))
    expect(Object.keys(lastInput())).not.toContain("includeInActiveLists")
  })

  it("true なら true を送り、ほかの入力は変えない", () => {
    s.source.selectedGroupId = "g1"
    renderHook(() => useItems({ includePurchased: true, includeInActiveLists: true, tagIds: ["a"] }))
    expect(lastInput()).toEqual({ groupId: "g1", tagIds: ["a"], includePurchased: true, includeInActiveLists: true })
  })

  it("purchasedOnly では includePurchased を true にして送る", () => {
    renderHook(() => useItems({ purchasedOnly: true, includeInActiveLists: true }))
    expect(lastInput()).toMatchObject({ includePurchased: true, includeInActiveLists: true })
  })

  it("groupId を明示して undefined にすると、選んでいるグループではなく個人 (null) を問い合わせる", () => {
    s.source.selectedGroupId = "g1"
    renderHook(() => useItems({ groupId: undefined, includeInActiveLists: true }))
    expect(lastInput().groupId).toBeNull()
  })

  it("認証が終わるまでは問い合わせを有効にしない", () => {
    s.source.isAuthLoading = true
    renderHook(() => useItems({ includeInActiveLists: true }))
    expect(s.getItemsQuery.mock.calls.at(-1)![1]).toMatchObject({ enabled: false })
  })

  it("サーバーの groupId null は undefined に直し、includePurchased false なら購入済みを除く (フラグがあっても)", () => {
    s.serverData = [serverItem("open"), serverItem("bought", { purchasedAt: new Date() }), serverItem("g", { groupId: "g1" })]
    const { result } = renderHook(() => useItems({ includeInActiveLists: true }))
    expect(result.current.items.map((i) => [i.id, i.groupId])).toEqual([["open", undefined], ["g", "g1"]])
    expect(result.current.items[0].tagIds).toEqual(["t1"])
  })
})

describe("useItems: 端末の DB", () => {
  let db: ShoppingMemosDB
  beforeEach(async () => {
    db = new ShoppingMemosDB(`use-items-attack-${crypto.randomUUID()}`)
    const now = new Date()
    await db.items.add({ id: "milk", name: "牛乳", quantity: 1, tagIds: ["t"], groupId: "g1", createdAt: now, updatedAt: now })
    await db.items.add({ id: "egg", name: "卵", quantity: 1, tagIds: ["t"], groupId: "g1", createdAt: new Date(now.getTime() + 1), updatedAt: now })
    await db.lists.add({ id: "l", name: "買い物", status: "in_progress", groupId: "g1", createdAt: now, updatedAt: now })
    await db.listItems.add({ id: "li", listId: "l", name: "牛乳", quantity: 1, tagIds: [], groupId: "g1", checked: false, createdAt: now, updatedAt: now })
    s.source = {
      mode: "guest",
      store: { db, queue: false, clock: {} },
      awaitingFirstSync: false,
      isAuthLoading: false,
      selectedGroupId: "g1",
    }
  })
  afterEach(async () => {
    await db.delete()
  })

  it("フラグの有無で結果が切り替わり、再描画で切り替えても取り直す", async () => {
    const { result, rerender } = renderHook(({ flag }) => useItems({ includeInActiveLists: flag }), { initialProps: { flag: false } })
    await waitFor(() => expect(result.current.items.map((i) => i.id)).toEqual(["egg"]))
    rerender({ flag: true })
    await waitFor(() => expect(result.current.items.map((i) => i.id)).toEqual(["milk", "egg"]))
    rerender({ flag: false })
    await waitFor(() => expect(result.current.items.map((i) => i.id)).toEqual(["egg"]))
  })

  it("選んでいるグループを切り替えると、別のグループの商品は混ざらない", async () => {
    const { result, rerender } = renderHook(() => useItems({ includeInActiveLists: true }))
    await waitFor(() => expect(result.current.items).toHaveLength(2))
    s.source = { ...s.source, selectedGroupId: "g2" }
    rerender()
    await waitFor(() => expect(result.current.items).toHaveLength(0))
    s.source = { ...s.source, selectedGroupId: undefined }
    rerender()
    await waitFor(() => expect(result.current.items).toHaveLength(0))
  })
})
