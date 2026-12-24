import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/** 端末にないリストの画面（#388）。自分で消したときは、一覧に移るまで「見つかりません」を挟まない */
interface Row {
  id: string
  name: string
  status: string
}
const h = vi.hoisted(() => ({
  list: null as Row | null,
  items: [] as Array<{ id: string; name: string; checked: boolean; quantity: number }>,
  query: "id=list-1",
  push: vi.fn(),
  replace: vi.fn(),
  deleteList: vi.fn(async () => {}),
}))
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: h.push, replace: h.replace }),
  useSearchParams: () => new URLSearchParams(h.query),
}))
vi.mock("@/components/features/sync/ConnectionBanner", () => ({ ConnectionBanner: () => null }))
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))
vi.mock("@/components/features/items/ItemSelector", () => ({ ItemSelector: () => null }))
vi.mock("@/hooks/data", () => ({
  useList: () => ({ list: h.list, items: h.items, isLoading: false }),
  useItems: () => ({ items: [], isLoading: false }),
  useTags: () => ({ tags: [], isLoading: false }),
  useListMutations: () => ({ deleteList: h.deleteList }),
}))

import ShoppingListPage from "../page"

const NOT_FOUND = "リストが見つかりません"
const skeleton = () => screen.getByRole("status", { name: "読み込み中" })

beforeEach(() => {
  h.list = { id: "list-1", name: "買い物", status: "in_progress" }
  h.items = [{ id: "e1", name: "牛乳", checked: false, quantity: 1 }]
  h.query = "id=list-1"
  h.push.mockReset()
  h.replace.mockReset()
  h.deleteList.mockReset().mockResolvedValue(undefined)
})
afterEach(cleanup)

describe("端末にないリストの画面", () => {
  it("開いている間にほかの端末で消えたら「リストが見つかりません」を出し、勝手に移らない", async () => {
    const { rerender } = render(<ShoppingListPage />)
    await screen.findByTestId("list-name")
    h.list = null
    rerender(<ShoppingListPage />)
    expect(screen.getByText(NOT_FOUND)).toBeInTheDocument()
    expect(h.push).not.toHaveBeenCalled()
  })

  it("id のない URL では、一覧に移るまで読み込み中にする", () => {
    h.query = ""
    h.list = null
    render(<ShoppingListPage />)
    expect(h.replace).toHaveBeenCalledWith("/lists")
    expect(skeleton()).toBeInTheDocument()
    expect(screen.queryByText(NOT_FOUND)).toBeNull()
  })

  const removals:Array<[string, () => Promise<void>]> = [
    [
      "メニューからの削除",
      async () => {
        fireEvent.click(await screen.findByTestId("list-menu-button"))
        fireEvent.click(screen.getByTestId("list-delete-menu"))
        fireEvent.click(await screen.findByTestId("list-delete-confirm"))
      },
    ],
    [
      "チェック 0 件の完了からの削除",
      async () => {
        fireEvent.click(await screen.findByTestId("complete-button"))
        fireEvent.click(await screen.findByTestId("no-checked-delete-list-only"))
      },
    ],
  ]

  it.each(removals)("%sが失敗した後にほかの端末で消えたら、読み込み中のままにしない", async (_, remove) => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    h.deleteList.mockRejectedValue(new Error("offline"))
    const { rerender } = render(<ShoppingListPage />)
    await remove()
    await screen.findByText("リストを削除できませんでした。もう一度お試しください")
    h.list = null
    rerender(<ShoppingListPage />)
    expect(screen.getByText(NOT_FOUND)).toBeInTheDocument()
    expect(h.push).not.toHaveBeenCalled()
  })

  it.each(removals)("%sでは、行が消えてから一覧に移るまで読み込み中にする", async (_, remove) => {
    let finish = () => {}
    h.deleteList.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)))
    const { rerender } = render(<ShoppingListPage />)
    await remove()
    await waitFor(() => expect(h.deleteList).toHaveBeenCalledTimes(1))
    h.list = null
    rerender(<ShoppingListPage />)
    expect(skeleton()).toBeInTheDocument()
    expect(screen.queryByText(NOT_FOUND)).toBeNull()

    await act(async () => finish())
    expect(h.push).toHaveBeenCalledWith("/lists")
    expect(skeleton()).toBeInTheDocument()
    expect(screen.queryByText(NOT_FOUND)).toBeNull()
  })
})
