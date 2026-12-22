import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"

/**
 * "offline" の間は merge を始めない（#62 O9 の D1）
 */
const state = vi.hoisted(() => ({
  user: { id: "user-1" } as { id: string } | null,
  isLoading: false,
  sessionKnown: true,
  status: "authenticated" as string,
  tags: [] as unknown[],
  items: [] as unknown[],
  mutateAsync: vi.fn(),
}))

vi.mock("@/components/features/e2ee/useE2eeApi", () => {
  const api = { getKeySet: async () => null }
  return { useE2eeApi: () => api }
})
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: state.user, isLoading: state.isLoading, sessionKnown: state.sessionKnown, status: state.status }),
}))
vi.mock("@/lib/db", () => ({
  db: {
    items: { toArray: async () => state.items },
    tags: { toArray: async () => state.tags },
    lists: { toArray: async () => [] },
    listItems: { toArray: async () => [] },
  },
}))
vi.mock("@/infrastructure/trpc/client", () => {
  // 取り込みの前に読む自分の個人のタグ（#298 の D5）。このテストでは空
  const utils = { client: { catalog: { getTags: { query: async () => [] } } } }
  return { trpc: { useUtils: () => utils, sync: { merge: { useMutation: () => ({ mutateAsync: state.mutateAsync }) } } } }
})
const guestData = vi.hoisted(() => ({
  clearGuestData: vi.fn(async () => {}),
  applyMergeOutcome: vi.fn<(userId: string, outcome: unknown) => Promise<void>>(async () => {}),
  migrated: true,
  watchCallback: null as null | (() => void),
  watchGuestWrites: vi.fn(),
}))
vi.mock("@/lib/db/guestData", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/guestData")>()),
  clearGuestData: guestData.clearGuestData,
  // ゲストの DB の読み書きは、このテストの疑似 DB（@/lib/db のモック）から読み、結果の反映は呼び出しだけを記録する
  loadGuestDataForMerge: async () => {
    const { db } = await import("@/lib/db")
    return {
      tags: await db.tags.toArray(),
      items: await db.items.toArray(),
      lists: await db.lists.toArray(),
      listItems: await db.listItems.toArray(),
    }
  },
  applyMergeOutcome: guestData.applyMergeOutcome,
  // ゲストの DB への書き込みの見張りは guestData.test.ts で確かめる。ここでは呼ばれたかと、知らせたときの動きを見る
  watchGuestWrites: guestData.watchGuestWrites,
  // 以前の仕組みからの移行は guestData.test.ts で確かめる
  ensureGuestDataMigrated: async () => guestData.migrated,
}))

import { DataMergeProvider, useDataMerge } from "../DataMergeContext"

const NOW = new Date("2026-03-01T09:00:00Z")
const MERGE_KEY = "data-merge-completed-user-1"
const defaultTags = () =>
  ["食品", "日用品", "エンタメ"].map((name) => ({ id: crypto.randomUUID(), name, createdAt: NOW, updatedAt: NOW }))
const guestItem = () => ({ id: crypto.randomUUID(), name: "牛乳", quantity: 1, tagIds: [], createdAt: NOW, updatedAt: NOW })
const result = (notImportedCount: number) => ({
  idMappings: [],
  mergeResult: { success: notImportedCount === 0, mergedCounts: {}, notImportedCount, errors: [] },
})

function Probe() {
  const { isMergeCompleted, error, retryMerge } = useDataMerge()
  return (
    <>
      <span data-testid="completed">{String(isMergeCompleted)}</span>
      <span data-testid="error">{error ?? ""}</span>
      <button onClick={retryMerge}>retry</button>
    </>
  )
}
const renderProvider = () =>
  render(
    <DataMergeProvider>
      <Probe />
    </DataMergeProvider>
  )

let reload: ReturnType<typeof vi.fn>

beforeEach(() => {
  localStorage.clear()
  state.user = { id: "user-1" }
  state.isLoading = false
  state.sessionKnown = true
  state.status = "authenticated"
  state.tags = defaultTags()
  state.items = []
  state.mutateAsync.mockReset().mockResolvedValue(result(0))
  guestData.clearGuestData.mockClear()
  guestData.applyMergeOutcome.mockClear()
  guestData.migrated = true
  guestData.watchCallback = null
  guestData.watchGuestWrites.mockReset().mockImplementation((cb: () => void) => {
    guestData.watchCallback = cb
    return () => {
      guestData.watchCallback = null
    }
  })
  reload = vi.fn()
  Object.defineProperty(window, "location", { configurable: true, value: { ...window.location, reload } })
  vi.spyOn(console, "log").mockImplementation(() => {})
})

// 同じユーザーのオブジェクトを使い回す（AuthContext は user を memo にしている）
const USER = { id: "user-1" }

function rerenderProvider(rerender: (ui: React.ReactElement) => void) {
  rerender(
    <DataMergeProvider>
      <Probe />
    </DataMergeProvider>
  )
}

describe("offline の間の merge（#62 O9）", () => {
  beforeEach(() => {
    state.user = USER
  })

  it("offline の間は merge を始めない（sync.merge を呼ばず、ゲスト DB のデータを消さない）", async () => {
    state.items = [guestItem()]
    state.status = "offline"
    state.sessionKnown = false
    renderProvider()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(state.mutateAsync).not.toHaveBeenCalled()
    expect(guestData.clearGuestData).not.toHaveBeenCalled()
    expect(guestData.applyMergeOutcome).not.toHaveBeenCalled()
    expect(screen.getByTestId("completed")).toHaveTextContent("false")
  })

  it("offline でも merge 済みの印があれば merge 済みとして扱う", async () => {
    localStorage.setItem(MERGE_KEY, "true")
    state.status = "offline"
    state.sessionKnown = false
    renderProvider()
    await waitFor(() => expect(screen.getByTestId("completed")).toHaveTextContent("true"))
    expect(state.mutateAsync).not.toHaveBeenCalled()
  })

  it("offline から authenticated に戻ると merge する", async () => {
    state.items = [guestItem()]
    state.status = "offline"
    state.sessionKnown = false
    const { rerender } = renderProvider()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(state.mutateAsync).not.toHaveBeenCalled()
    state.status = "authenticated"
    state.sessionKnown = true
    rerenderProvider(rerender)
    await waitFor(() => expect(state.mutateAsync).toHaveBeenCalledTimes(1))
  })
})
