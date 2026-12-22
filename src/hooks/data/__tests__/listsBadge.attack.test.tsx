import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderHook, waitFor } from "@testing-library/react"
import { ShoppingMemosDB } from "@/lib/db"

/**
 * 下のナビのバッジ (BottomNav: useLists({status:"in_progress"})) とリスト画面 (useListsWithItems({status:"in_progress"})) の件数 (#261)。
 * 個人と各グループを切り替えながら、同じ件数になること
 */
const s = vi.hoisted(() => ({ source: {} as Record<string, unknown> }))
vi.mock("../useCatalogSource", () => ({ useCatalogSource: () => s.source }))

import { useLists, useListsWithItems } from "../useLists"

const rows = [
  { id: "p1", groupId: null, status: "in_progress" },
  { id: "p2", groupId: null, status: "completed" },
  { id: "a1", groupId: "ga", status: "in_progress" },
  { id: "a2", groupId: "ga", status: "in_progress" },
  { id: "b1", groupId: "gb", status: "in_progress" },
  { id: "b2", groupId: "gb", status: "completed" },
]
const useBadge = () => useLists({ status: "in_progress" }).lists.length // BottomNav と同じ呼び方
const useScreenCount = () => useListsWithItems({ status: "in_progress" }).lists.length // lists/page.tsx と同じ呼び方
const expected: [string | undefined, number][] = [[undefined, 1], ["ga", 2], ["gb", 1], ["gc", 0]]

describe("バッジとリスト画面の件数 (端末の DB)", () => {
  let db: ShoppingMemosDB
  beforeEach(async () => {
    db = new ShoppingMemosDB(`badge-attack-${crypto.randomUUID()}`)
    const now = new Date()
    for (const r of rows) await db.lists.add({ id: r.id, name: r.id, status: r.status as "in_progress", groupId: r.groupId ?? undefined, createdAt: now, updatedAt: now })
    s.source = { mode: "guest", store: { db, queue: false, clock: {} }, awaitingFirstSync: false, isAuthLoading: false, selectedGroupId: undefined }
  })
  afterEach(async () => {
    await db.delete()
  })

  it("個人と各グループを切り替えても、バッジとリスト画面は同じ件数", async () => {
    const { result, rerender } = renderHook(() => [useBadge(), useScreenCount()])
    for (const [group, n] of expected) {
      s.source = { ...s.source, selectedGroupId: group }
      rerender()
      await waitFor(() => expect(result.current).toEqual([n, n]))
    }
  })
})
