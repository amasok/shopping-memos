import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderHook, waitFor } from "@testing-library/react"
import { ShoppingMemosDB } from "@/lib/db"

/** useItems の includeInActiveLists (#263): 端末の DB の再取得 */
const s = vi.hoisted(() => ({
  source: {} as Record<string, unknown>,
}))

vi.mock("../useCatalogSource", () => ({ useCatalogSource: () => s.source }))

import { useItems } from "../useItems"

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
