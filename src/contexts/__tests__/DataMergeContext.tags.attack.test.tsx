import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, waitFor, fireEvent } from "@testing-library/react"

/**
 * 取り込みのタグのまとめの境界（#298 の D5）: ID の重なり・自分のタグと同じ ID・分割送信のやり直し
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

import { DataMergeProvider, useDataMerge } from "../DataMergeContext"
import { syncMergeStrictInputSchema } from "@/shared/schemas/sync"
import { MERGE_SEND_LIMITS, TEXT_LIMITS } from "@/shared/schemas/limits"
import type { MergeOutcome } from "@/lib/db/guestData"

const NOW = new Date("2026-03-01T09:00:00Z")
const OWN_FOOD = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const OWN_FOOD2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const T1 = "11111111-1111-4111-8111-111111111111"
const T2 = "22222222-2222-4222-8222-222222222222"
const T3 = "55555555-5555-4555-8555-555555555555"

const tag = (id: string, name: string) => ({ id, name, createdAt: NOW })
const item = (id: string, name: string, tagIds: string[]) => ({ id, name, quantity: 1, tagIds, createdAt: NOW, updatedAt: NOW })
const entry = (id: string, listId: string, tagIds: string[]) => ({
  id, listId, name: "牛乳", quantity: 1, tagIds, checked: false, createdAt: NOW, updatedAt: NOW,
})
const ok = { mergeResult: { success: true, mergedCounts: {}, notImportedCount: 0, notImported: [], errors: [] } }
const uuidN = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`

function Probe() {
  const { error, retryMerge } = useDataMerge()
  return (
    <div>
      <span data-testid="error">{error ?? ""}</span>
      <button onClick={retryMerge}>retry</button>
    </div>
  )
}
const renderProvider = () => render(<DataMergeProvider><Probe /></DataMergeProvider>)
const sent = () => state.mutateAsync.mock.calls.map((c) => (c[0] as { data: Record<string, Array<Record<string, unknown>>> }).data)

beforeEach(() => {
  localStorage.clear()
  state.tags = []
  state.items = []
  state.lists = []
  state.listItems = []
  state.getTags.mockReset().mockResolvedValue([])
  state.mutateAsync.mockReset().mockResolvedValue(ok)
  guestData.applyMergeOutcome.mockClear()
  Object.defineProperty(window, "location", { configurable: true, value: { ...window.location, reload: vi.fn() } })
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
})

describe("付け替えで ID が重なる", () => {
  it("アイテムのタグが付け替え先と重なっても、tagIds は重複なしの 1 つになり、サーバーの厳密な検証を通る", async () => {
    state.getTags.mockResolvedValue([{ id: OWN_FOOD, name: "食品" }])
    // T1 と T2 はどちらも「食品」。アイテムは T1・T2・自分の食品のタグ ID をすべて持つ
    state.tags = [tag(T1, "食品"), tag(T2, "食品")]
    state.items = [item(uuidN(1), "牛乳", [T1, T2, OWN_FOOD])]
    state.lists = [{ id: uuidN(50), name: "買い物", status: "in_progress", createdAt: NOW }]
    state.listItems = [entry(uuidN(60), uuidN(50), [T2, T1])]
    renderProvider()
    await waitFor(() => expect(state.mutateAsync).toHaveBeenCalledTimes(1))
    const [data] = sent()
    expect(data.tags).toEqual([])
    expect(data.items[0].tagIds).toEqual([OWN_FOOD])
    expect(data.listItems[0].tagIds).toEqual([OWN_FOOD])
    expect(syncMergeStrictInputSchema.safeParse({ data }).success).toBe(true)
  })

  it("自分のタグに同じ名前が 2 つあるときは、ゲストの同じ名前のタグすべてを最初の自分のタグに付け替える", async () => {
    state.getTags.mockResolvedValue([{ id: OWN_FOOD, name: "食品" }, { id: OWN_FOOD2, name: "食品" }])
    state.tags = [tag(T1, "食品"), tag(T2, "食品"), tag(T3, "日用品")]
    state.items = [item(uuidN(1), "牛乳", [T1, T2, T3])]
    renderProvider()
    await waitFor(() => expect(state.mutateAsync).toHaveBeenCalledTimes(1))
    const [data] = sent()
    expect(data.tags.map((t) => t.id)).toEqual([T3])
    expect(data.items[0].tagIds).toEqual([OWN_FOOD, T3])
  })

  it("自分のタグと同じ ID・同じ名前のゲストのタグ（前の取り込みで作ったもの）は送らず、参照はそのまま", async () => {
    state.getTags.mockResolvedValue([{ id: T1, name: "食品" }])
    state.tags = [tag(T1, "食品")]
    state.items = [item(uuidN(1), "牛乳", [T1])]
    renderProvider()
    await waitFor(() => expect(state.mutateAsync).toHaveBeenCalledTimes(1))
    const [data] = sent()
    expect(data.tags).toEqual([])
    expect(data.items[0].tagIds).toEqual([T1])
    await waitFor(() => expect(guestData.applyMergeOutcome).toHaveBeenCalledTimes(1))
    expect((guestData.applyMergeOutcome.mock.calls[0][1] as MergeOutcome).sent.tags).toEqual([T1])
  })

  it("自分のタグと同じ ID で名前の違うゲストのタグは、名前では付け替えず送る（ID の衝突はサーバーが付け替える）", async () => {
    state.getTags.mockResolvedValue([{ id: T1, name: "食品" }])
    state.tags = [tag(T1, "日用品")]
    state.items = [item(uuidN(1), "牛乳", [T1])]
    renderProvider()
    await waitFor(() => expect(state.mutateAsync).toHaveBeenCalledTimes(1))
    const [data] = sent()
    expect(data.tags.map((t) => t.id)).toEqual([T1])
    expect(data.items[0].tagIds).toEqual([T1])
  })

  it("名前は完全一致だけ。大文字小文字・前後の空白・全角半角の違うタグはまとめない", async () => {
    state.getTags.mockResolvedValue([{ id: OWN_FOOD, name: "Food" }])
    state.tags = [tag(T1, "food"), tag(T2, "Food "), tag(T3, "Ｆood")]
    state.items = [item(uuidN(1), "牛乳", [T1, T2, T3])]
    renderProvider()
    await waitFor(() => expect(state.mutateAsync).toHaveBeenCalledTimes(1))
    expect(sent()[0].tags.map((t) => t.id)).toEqual([T1, T2, T3])
  })

  it("送る名前（長すぎて切り詰めた後）で突き合わせる", async () => {
    const clipped = "あ".repeat(TEXT_LIMITS.tagName)
    state.getTags.mockResolvedValue([{ id: OWN_FOOD, name: clipped }])
    state.tags = [tag(T1, clipped + "余分")]
    state.items = [item(uuidN(1), "牛乳", [T1])]
    renderProvider()
    await waitFor(() => expect(state.mutateAsync).toHaveBeenCalledTimes(1))
    const [data] = sent()
    expect(data.tags).toEqual([])
    expect(data.items[0].tagIds).toEqual([OWN_FOOD])
  })
})

describe("分割送信のやり直し", () => {
  it("2 つ目のリクエストが失敗した後の再試行は、自分のタグを読み直し、1 つ目で作ったタグを送り直さずに最後まで送る", async () => {
    state.tags = [tag(T1, "食品"), tag(T2, "食品")]
    state.items = Array.from({ length: MERGE_SEND_LIMITS.items + 1 }, (_, i) => item(uuidN(100 + i), `品${i}`, [T2]))
    state.mutateAsync.mockResolvedValueOnce(ok).mockRejectedValueOnce(new Error("network error"))
    renderProvider()
    await waitFor(() => expect(screen.getByTestId("error")).toHaveTextContent(/^データを取り込めませんでした。/))
    expect(guestData.applyMergeOutcome).not.toHaveBeenCalled()
    expect(localStorage.getItem("data-merge-completed-user-1")).toBeNull()
    // 1 回目: 最初の「食品」(T1) だけを送り、T2 は T1 に付け替わっている
    expect(sent()[0].tags.map((t) => t.id)).toEqual([T1])
    expect(sent()[0].items.every((i) => (i.tagIds as string[]).join() === T1)).toBe(true)

    // 再試行の時点では、サーバーに T1 の「食品」ができている
    state.getTags.mockResolvedValue([{ id: T1, name: "食品" }])
    state.mutateAsync.mockReset().mockResolvedValue(ok)
    fireEvent.click(screen.getByText("retry"))
    await waitFor(() => expect(guestData.applyMergeOutcome).toHaveBeenCalledTimes(1))
    expect(state.getTags).toHaveBeenCalledTimes(2)
    for (const data of sent()) {
      expect(data.tags).toEqual([])
      expect(syncMergeStrictInputSchema.safeParse({ data }).success).toBe(true)
    }
    const allItems = sent().flatMap((d) => d.items)
    expect(allItems).toHaveLength(MERGE_SEND_LIMITS.items + 1)
    expect(allItems.every((i) => (i.tagIds as string[]).join() === T1)).toBe(true)
    const outcome = guestData.applyMergeOutcome.mock.calls[0][1] as MergeOutcome
    expect([...outcome.sent.tags].sort()).toEqual([T1, T2])
  })

  it("1 つ目のリクエストが失敗しても、ゲストのデータは消さず完了の印も付けない", async () => {
    state.tags = [tag(T1, "食品")]
    state.items = [item(uuidN(1), "牛乳", [T1])]
    state.mutateAsync.mockRejectedValue(new Error("boom"))
    renderProvider()
    await waitFor(() => expect(screen.getByTestId("error")).toHaveTextContent(/^データを取り込めませんでした。/))
    expect(guestData.applyMergeOutcome).not.toHaveBeenCalled()
    expect(localStorage.getItem("data-merge-completed-user-1")).toBeNull()
  })
})
