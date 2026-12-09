import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"

/**
 * #260 壊しにいく側: リストの詳細の「アイテムを追加」のシート（本物の ItemSelector を使う）
 */
const state = vi.hoisted(() => ({
  refetch: vi.fn(),
  addItemToList: vi.fn(),
  addNewItemToList: vi.fn(),
}))

// オフラインの知らせは ConnectionBanner.test.tsx で確かめる（#62 O9）
vi.mock("@/components/features/sync/ConnectionBanner", () => ({ ConnectionBanner: () => null }))
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams("id=list-1"),
}))
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))
vi.mock("@/hooks/data", () => ({
  useList: () => ({
    list: { id: "list-1", name: "買い物", status: "in_progress", groupId: null },
    items: [],
    isLoading: false,
    refetch: state.refetch,
  }),
  useItems: () => ({ items: [], isLoading: false }),
  useTags: () => ({ tags: [], isLoading: false }),
  useTagMutations: () => ({ createTag: vi.fn() }),
  useListMutations: () => ({
    checkItem: vi.fn(),
    removeItemFromList: vi.fn(),
    addItemToList: state.addItemToList,
    addNewItemToList: state.addNewItemToList,
    updateList: vi.fn(),
    deleteList: vi.fn(),
    finishShopping: vi.fn(),
  }),
}))

import ShoppingListPage from "../page"
import { ToastProvider } from "@/contexts/ToastContext"

const submit = () => screen.getByTestId("item-selector-submit")
const nameInput = () => screen.getByPlaceholderText("例: 牛乳")

async function openSheet() {
  render(
    <ToastProvider>
      <ShoppingListPage />
    </ToastProvider>
  )
  fireEvent.click(await screen.findByTestId("fab-add-item"))
  await screen.findByTestId("item-selector-submit")
}

beforeEach(() => {
  state.refetch.mockReset()
  state.addItemToList.mockReset().mockResolvedValue(undefined)
  state.addNewItemToList.mockReset().mockResolvedValue(undefined)
  vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("リストへの追加のシート", () => {
  it("何も入れていないと、理由を出して押せない", async () => {
    await openSheet()
    expect(submit()).toHaveTextContent("商品を選ぶか名前を入力")
    expect(submit()).toBeDisabled()
  })

  it("名前を入れたまま追加すると、その商品が 1 件だけリストに追加される", async () => {
    await openSheet()
    fireEvent.change(nameInput(), { target: { value: "パン" } })
    expect(submit()).toHaveTextContent("1件を追加")
    fireEvent.click(submit())
    await waitFor(() => expect(state.addNewItemToList).toHaveBeenCalledTimes(1))
    expect(state.addNewItemToList).toHaveBeenCalledWith(expect.objectContaining({ listId: "list-1", name: "パン", quantity: 1 }))
    expect(state.addItemToList).not.toHaveBeenCalled()
  })

  it("追加を続けて押しても、同じ商品は二重に追加されない", async () => {
    await openSheet()
    fireEvent.change(nameInput(), { target: { value: "パン" } })
    fireEvent.click(submit())
    fireEvent.click(submit())
    await waitFor(() => expect(state.refetch).toHaveBeenCalled())
    expect(state.addNewItemToList).toHaveBeenCalledTimes(1)
  })

  it("2 件目の追加で失敗すると、済んだ 1 件目は外れ、2 件目と自動確定の商品が残り、押し直しても 1 件目は二重に追加されない", async () => {
    state.addNewItemToList
      .mockResolvedValueOnce(undefined) // X
      .mockRejectedValueOnce(new Error("boom")) // Y
      .mockResolvedValue(undefined)
    await openSheet()
    fireEvent.change(nameInput(), { target: { value: "X" } })
    fireEvent.click(screen.getByRole("button", { name: "リストに追加" }))
    fireEvent.change(nameInput(), { target: { value: "Y" } })
    fireEvent.change(nameInput(), { target: { value: "Y" } })
    fireEvent.click(submit())
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument())
    await waitFor(() => expect(submit()).not.toBeDisabled())
    expect(submit()).toHaveTextContent("1件を追加")

    fireEvent.click(submit())
    await waitFor(() => expect(state.addNewItemToList).toHaveBeenCalledTimes(3))
    const names = state.addNewItemToList.mock.calls.map((c) => c[0].name)
    expect(names).toEqual(["X", "Y", "Y"])
  })
})
