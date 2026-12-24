import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, waitFor } from "@testing-library/react"

/**
 * 取り込みの前に、ゲストのタグを自分の個人のタグと名前で突き合わせる（#298 の D5。sync「ゲストのデータの取り込みでのタグのまとめ」）
 */

const state = vi.hoisted(() => ({
  tags: [] as unknown[],
  items: [] as unknown[],
  lists: [] as unknown[],
  listItems: [] as unknown[],
  mutateAsync: vi.fn(),
  getTags: vi.fn(),
}))

vi.mock("@/components/features/e2ee/useE2eeApi", () => {
  const api = { getKeySet: async () => null }
  return { useE2eeApi: () => api }
})
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: { id: "user-1" }, isLoading: false }),
}))
vi.mock("@/infrastructure/trpc/client", () => {
  const utils = { client: { catalog: { getTags: { query: (input: unknown) => state.getTags(input) } } } }
  return { trpc: { useUtils: () => utils, sync: { merge: { useMutation: () => ({ mutateAsync: state.mutateAsync }) } } } }
})

const guestData = vi.hoisted(() => ({
  applyMergeOutcome: vi.fn<(userId: string, outcome: unknown) => Promise<void>>(async () => {}),
}))
vi.mock("@/lib/db/guestData", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/guestData")>()),
  loadGuestDataForMerge: async () => ({
    tags: state.tags,
    items: state.items,
    lists: state.lists,
    listItems: state.listItems,
  }),
  applyMergeOutcome: guestData.applyMergeOutcome,
  ensureGuestDataMigrated: async () => true,
}))

import { DataMergeProvider } from "../DataMergeContext"
import { syncMergeStrictInputSchema } from "@/shared/schemas/sync"
import type { MergeOutcome } from "@/lib/db/guestData"

const NOW = new Date("2026-03-01T09:00:00Z")
const OWN_FOOD = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const T1 = "11111111-1111-4111-8111-111111111111"
const T2 = "22222222-2222-4222-8222-222222222222"
const I1 = "33333333-3333-4333-8333-333333333333"
const I2 = "44444444-4444-4444-8444-444444444444"

const tag = (id: string, name: string) => ({ id, name, createdAt: NOW })
const item = (id: string, name: string, tagIds: string[]) => ({ id, name, quantity: 1, tagIds, createdAt: NOW, updatedAt: NOW })

function renderProvider() {
  render(
    <DataMergeProvider>
      <div />
    </DataMergeProvider>
  )
}

beforeEach(() => {
  localStorage.clear()
  state.tags = []
  state.items = []
  state.lists = []
  state.listItems = []
  state.getTags.mockReset().mockResolvedValue([])
  state.mutateAsync.mockReset().mockResolvedValue({
    mergeResult: { success: true, mergedCounts: {}, notImportedCount: 0, notImported: [], errors: [] },
  })
  guestData.applyMergeOutcome.mockClear()
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...window.location, reload: vi.fn() },
  })
})

describe("取り込みのタグのまとめ（#298 の D5）", () => {
  it("取り込みの直前に、自分の個人のタグ（catalog.getTags を groupId なし）を読む", async () => {
    state.items = [item(I1, "牛乳", [])]
    renderProvider()
    await waitFor(() => expect(state.mutateAsync).toHaveBeenCalledTimes(1))
    expect(state.getTags).toHaveBeenCalledWith({})
    expect(state.getTags.mock.invocationCallOrder[0]).toBeLessThan(state.mutateAsync.mock.invocationCallOrder[0])
  })

  it("同じ名前の自分のタグがあるゲストのタグは送らずに付け替える", async () => {
    state.getTags.mockResolvedValue([{ id: OWN_FOOD, name: "食品", usageCount: 3 }])
    state.tags = [tag(T1, "食品")]
    state.items = [item(I1, "牛乳", [T1])]
    renderProvider()
    await waitFor(() => expect(state.mutateAsync).toHaveBeenCalledTimes(1))
    const { data } = state.mutateAsync.mock.calls[0][0]
    expect(data.tags).toEqual([])
    expect(data.items[0].tagIds).toEqual([OWN_FOOD])
    expect(syncMergeStrictInputSchema.safeParse({ data }).success).toBe(true)
  })

  it("ゲストの同じ名前のタグは最初の 1 つだけを送る", async () => {
    state.tags = [tag(T1, "食品"), tag(T2, "食品")]
    state.items = [item(I1, "牛乳", [T1]), item(I2, "卵", [T2])]
    renderProvider()
    await waitFor(() => expect(state.mutateAsync).toHaveBeenCalledTimes(1))
    const { data } = state.mutateAsync.mock.calls[0][0]
    expect(data.tags.map((t: { id: string }) => t.id)).toEqual([T1])
    expect(data.items.map((i: { tagIds: string[] }) => i.tagIds)).toEqual([[T1], [T1]])
  })

  it("自分のタグを読めなければ取り込みは何も送らず、ゲストのデータは消さない", async () => {
    state.getTags.mockRejectedValue(new Error("Failed to fetch"))
    state.tags = [tag(T1, "食品")]
    state.items = [item(I1, "牛乳", [T1])]
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    renderProvider()
    // 取り込みが失敗で終わるまで待つ
    await waitFor(() => expect(log).toHaveBeenCalledWith("Data merge failed:", expect.any(Error)))
    log.mockRestore()
    expect(state.getTags).toHaveBeenCalledTimes(1)
    expect(state.mutateAsync).not.toHaveBeenCalled()
    expect(guestData.applyMergeOutcome).not.toHaveBeenCalled()
    expect(localStorage.getItem("data-merge-completed-user-1")).toBeNull()
  })

  it("送らなかったタグはゲストの DB から消す側に数え、取り込めなかった商品は付け替えた後の tagIds で残す", async () => {
    state.getTags.mockResolvedValue([{ id: OWN_FOOD, name: "食品" }])
    state.tags = [tag(T1, "食品")]
    state.items = [item(I1, "牛乳", [T1])]
    state.mutateAsync.mockResolvedValue({
      mergeResult: {
        success: true, mergedCounts: {}, notImportedCount: 1, errors: [],
        notImported: [{ entity: "items", requestIndex: 0 }],
      },
    })
    renderProvider()
    await waitFor(() => expect(guestData.applyMergeOutcome).toHaveBeenCalledTimes(1))
    const outcome = guestData.applyMergeOutcome.mock.calls[0][1] as MergeOutcome
    expect(outcome.sent.tags).toEqual([T1])
    expect(outcome.keep.tags).toEqual([])
    expect(outcome.keep.items).toEqual([I1])
    expect(outcome.records.items.find((i) => i.id === I1)?.tagIds).toEqual([OWN_FOOD])
  })
})
