import { describe, expect, it, vi } from "vitest"
import { renderHook } from "@testing-library/react"

/**
 * 履歴の取り消しのあとのキャッシュ（#262）。
 * 完了を元に戻したあとにリストの詳細を開くので、サーバーファーストでは shopping.getList も無効にする
 */
const m = vi.hoisted(() => ({
  options: {} as Record<string, { onSuccess?: () => void }>,
  invalidate: {
    getHistory: vi.fn(),
    getLists: vi.fn(),
    getList: vi.fn(),
  },
  refreshCatalog: vi.fn(),
}))

vi.mock("../useCatalogSource", () => ({
  useCatalogSource: () => ({ mode: "server", refreshCatalog: m.refreshCatalog }),
  requireStore: vi.fn(),
}))
vi.mock("@/infrastructure/trpc/client", () => {
  const mutation = (name: string) => ({
    useMutation: (opts: { onSuccess?: () => void }) => {
      m.options[name] = opts
      return { mutateAsync: vi.fn(), isPending: false }
    },
  })
  return {
    trpc: {
      useUtils: () => ({
        shopping: {
          getHistory: { invalidate: m.invalidate.getHistory },
          getLists: { invalidate: m.invalidate.getLists },
          getList: { invalidate: m.invalidate.getList },
        },
      }),
      shopping: {
        revertHistory: mutation("revertHistory"),
        deleteHistory: mutation("deleteHistory"),
      },
    },
  }
})

import { useHistoryMutations } from "../useHistoryMutations"

describe("useHistoryMutations のキャッシュの無効化", () => {
  it("サーバーファーストで履歴を取り消すと、リストの詳細のキャッシュも無効にする", () => {
    renderHook(() => useHistoryMutations())

    m.options.revertHistory.onSuccess?.()

    expect(m.invalidate.getList).toHaveBeenCalledTimes(1)
    expect(m.invalidate.getHistory).toHaveBeenCalledTimes(1)
    expect(m.invalidate.getLists).toHaveBeenCalledTimes(1)
    expect(m.refreshCatalog).toHaveBeenCalledTimes(1)
  })
})
