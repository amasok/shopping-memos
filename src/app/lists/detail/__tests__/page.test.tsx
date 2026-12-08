import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"

/**
 * 買い物リストの画面の完了（179b。openspec の shopping「チェック 0 件の完了」）と、
 * メニューからのリストの削除（#191。openspec の shopping「メニューからのリストの削除」）
 *
 * hooks をモックし、ダイアログの選択と完了の失敗の表示を確かめる。
 * 端末の DB・サーバーでの結果は E2E（e2e/shopping.spec.ts・e2e/auth/）で確かめる
 */
const state = vi.hoisted(() => ({
  items: [] as Array<{ id: string; name: string; checked: boolean; quantity: number }>,
  push: vi.fn(),
  replace: vi.fn(),
  refetch: vi.fn(),
  deleteList: vi.fn(),
  finishShopping: vi.fn(),
  checkItem: vi.fn(),
  addItemToList: vi.fn(),
  addNewItemToList: vi.fn(),
  selectorOnSubmit: null as null | ((data: { selectedItemIds: string[]; newItems: Array<{ name: string; quantity: number; tagIds: string[] }> }) => Promise<void>),
}))

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: state.push, replace: state.replace }),
  useSearchParams: () => new URLSearchParams("id=list-1"),
}))
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))
vi.mock("@/components/features/items/ItemSelector", () => ({
  ItemSelector: (props: { onSubmit: NonNullable<typeof state.selectorOnSubmit> }) => {
    state.selectorOnSubmit = props.onSubmit
    return null
  },
}))
vi.mock("@/hooks/data", () => ({
  useList: () => ({
    list: { id: "list-1", name: "買い物", status: "in_progress", groupId: null },
    items: state.items,
    isLoading: false,
    refetch: state.refetch,
  }),
  useItems: () => ({ items: [], isLoading: false }),
  useTags: () => ({ tags: [], isLoading: false }),
  useListMutations: () => ({
    checkItem: state.checkItem,
    removeItemFromList: vi.fn(),
    addItemToList: state.addItemToList,
    addNewItemToList: state.addNewItemToList,
    updateList: vi.fn(),
    deleteList: state.deleteList,
    finishShopping: state.finishShopping,
  }),
}))

import ShoppingListPage from "../page"
import { ToastProvider } from "@/contexts/ToastContext"
import { PartialSubmitError } from "@/components/features/items/partialSubmit"

const entry = (id: string, name: string, checked: boolean) => ({ id, name, checked, quantity: 1 })

/** BottomSheet は開くと 1 フレーム後に表示される */
async function openNoCheckedDialog() {
  fireEvent.click(await screen.findByTestId("partial-complete-button"))
  return screen.findByTestId("no-checked-dialog")
}

beforeEach(() => {
  state.items = [entry("li-milk", "牛乳", false), entry("li-egg", "卵", false)]
  state.push.mockReset()
  state.refetch.mockReset()
  state.deleteList.mockReset().mockResolvedValue({ success: true })
  state.finishShopping.mockReset().mockResolvedValue({ historyId: "list-1" })
  state.checkItem.mockReset().mockResolvedValue(undefined)
  state.addItemToList.mockReset().mockResolvedValue(undefined)
  state.addNewItemToList.mockReset().mockResolvedValue(undefined)
  state.selectorOnSubmit = null
})

afterEach(() => {
  cleanup()
})

describe("チェック 0 件の完了（179b）", () => {
  it("チェック 0 件で完了を押すと確認ダイアログを出す", async () => {
    render(<ShoppingListPage />)

    const button = await screen.findByTestId("partial-complete-button")
    expect(button).toHaveTextContent("買い物を完了")
    expect(button).not.toBeDisabled()

    const dialog = await openNoCheckedDialog()
    expect(screen.getByTestId("bottom-sheet-title")).toHaveTextContent("カゴに入れたものがありません")
    expect(dialog).toHaveTextContent("履歴は作らずに、このリストを削除します。リストの商品はどうしますか？")
    expect(screen.getByTestId("no-checked-delete-with-items")).toHaveTextContent("リストの商品ごと消す")
    expect(screen.getByTestId("no-checked-delete-list-only")).toHaveTextContent("リストだけ消して商品は元に戻す")
    expect(screen.getByTestId("no-checked-cancel")).toHaveTextContent("キャンセル")
    expect(state.finishShopping).not.toHaveBeenCalled()
  })

  it("リストの商品ごと消すと、商品も消す指定でリストを削除し、一覧に移る", async () => {
    render(<ShoppingListPage />)
    await openNoCheckedDialog()

    fireEvent.click(screen.getByTestId("no-checked-delete-with-items"))

    await waitFor(() => expect(state.push).toHaveBeenCalledWith("/lists"))
    expect(state.deleteList).toHaveBeenCalledWith("list-1", { deleteCatalogItems: true })
    expect(state.finishShopping).not.toHaveBeenCalled()
  })

  it("リストだけ消すと、商品を消さない指定でリストを削除し、一覧に移る", async () => {
    render(<ShoppingListPage />)
    await openNoCheckedDialog()

    fireEvent.click(screen.getByTestId("no-checked-delete-list-only"))

    await waitFor(() => expect(state.push).toHaveBeenCalledWith("/lists"))
    expect(state.deleteList).toHaveBeenCalledWith("list-1", { deleteCatalogItems: false })
    expect(state.finishShopping).not.toHaveBeenCalled()
  })

  it("キャンセルするとリストはそのまま", async () => {
    render(<ShoppingListPage />)
    await openNoCheckedDialog()

    fireEvent.click(screen.getByTestId("no-checked-cancel"))

    await waitFor(() => expect(screen.queryByTestId("no-checked-dialog")).toBeNull())
    expect(state.deleteList).not.toHaveBeenCalled()
    expect(state.finishShopping).not.toHaveBeenCalled()
    expect(state.push).not.toHaveBeenCalled()
  })

  it("削除に失敗したらダイアログにエラーを出し、リストの画面のまま", async () => {
    state.deleteList.mockRejectedValue(new Error("network"))
    render(<ShoppingListPage />)
    await openNoCheckedDialog()

    fireEvent.click(screen.getByTestId("no-checked-delete-list-only"))

    expect(await screen.findByTestId("no-checked-error")).toHaveTextContent("リストを削除できませんでした")
    expect(state.push).not.toHaveBeenCalled()
    expect(screen.getByTestId("no-checked-delete-list-only")).not.toBeDisabled()
  })
})

describe("チェック済みの商品がある完了", () => {
  it("チェック済みが 1 件以上なら、ダイアログを出さずに完了して履歴に移る", async () => {
    state.items = [entry("li-milk", "牛乳", true), entry("li-egg", "卵", false)]
    render(<ShoppingListPage />)

    fireEvent.click(await screen.findByTestId("partial-complete-button"))

    await waitFor(() => expect(state.push).toHaveBeenCalledWith("/history"))
    expect(state.finishShopping).toHaveBeenCalledWith("list-1", "買い物")
    expect(screen.queryByTestId("no-checked-dialog")).toBeNull()
  })

  it("完了に失敗したら画面にエラーを出す", async () => {
    state.items = [entry("li-milk", "牛乳", true), entry("li-egg", "卵", false)]
    state.finishShopping.mockRejectedValue(new Error("カゴに入れた商品がありません"))
    render(<ShoppingListPage />)

    fireEvent.click(await screen.findByTestId("partial-complete-button"))

    const alert = await screen.findByTestId("complete-error")
    expect(alert).toHaveAttribute("role", "alert")
    expect(alert).toHaveTextContent("買い物を完了できませんでした")
    expect(alert).toHaveTextContent("カゴに入れた商品がありません")
    // リストを読み直し、リストの画面のまま操作を続けられる
    expect(state.refetch).toHaveBeenCalled()
    expect(state.push).not.toHaveBeenCalled()
    expect(screen.getByTestId("partial-complete-button")).not.toBeDisabled()
  })

  it("全部チェック済みの完了ボタンでも、失敗したらエラーを出す", async () => {
    state.items = [entry("li-milk", "牛乳", true)]
    state.finishShopping.mockRejectedValue(new Error("このリストは既に完了しています"))
    render(<ShoppingListPage />)

    fireEvent.click(await screen.findByTestId("complete-button"))

    expect(await screen.findByTestId("complete-error")).toHaveTextContent("このリストは既に完了しています")
    expect(state.push).not.toHaveBeenCalled()
  })
})

describe("メニューからのリストの削除（#191）", () => {
  /** メニューの「リストを削除」からダイアログを開く */
  async function openDeleteDialog() {
    fireEvent.click(await screen.findByTestId("list-menu-button"))
    fireEvent.click(screen.getByTestId("list-delete-menu"))
    return screen.findByTestId("list-delete-dialog")
  }

  it("メニューの削除のダイアログは商品の扱いを選ばせる", async () => {
    render(<ShoppingListPage />)
    const dialog = await openDeleteDialog()

    expect(dialog).toHaveTextContent("このリストを削除しますか？")
    expect(dialog).toHaveTextContent("リストの商品（2件）はどうしますか？")
    expect(dialog).toHaveTextContent("リストだけ消して商品は元に戻す")
    expect(dialog).toHaveTextContent("買いたいものの一覧に戻ります")
    expect(dialog).toHaveTextContent("リストの商品ごと消す")
    expect(dialog).toHaveTextContent("同じ名前のまだ買っていない商品も消します。買った商品と履歴は残ります")
    expect(screen.getByTestId("list-delete-option-list-only")).toBeChecked()
    expect(screen.getByTestId("list-delete-option-with-items")).not.toBeChecked()
  })

  it("メニューで商品ごと消すと、商品も消す指定でリストを削除し、一覧に移る", async () => {
    render(<ShoppingListPage />)
    await openDeleteDialog()

    fireEvent.click(screen.getByTestId("list-delete-option-with-items"))
    fireEvent.click(screen.getByTestId("list-delete-confirm"))

    await waitFor(() => expect(state.push).toHaveBeenCalledWith("/lists"))
    expect(state.deleteList).toHaveBeenCalledWith("list-1", { deleteCatalogItems: true })
  })

  it("メニューでリストだけ消すと、商品を消さない指定でリストを削除し、一覧に移る", async () => {
    render(<ShoppingListPage />)
    await openDeleteDialog()

    fireEvent.click(screen.getByTestId("list-delete-confirm"))

    await waitFor(() => expect(state.push).toHaveBeenCalledWith("/lists"))
    expect(state.deleteList).toHaveBeenCalledWith("list-1", { deleteCatalogItems: false })
  })

  it("商品がないリストはメニューで選ばせずにリストだけを消す", async () => {
    state.items = []
    render(<ShoppingListPage />)
    await openDeleteDialog()

    expect(screen.queryByTestId("list-delete-option-with-items")).toBeNull()
    expect(screen.queryByTestId("list-delete-option-list-only")).toBeNull()
    fireEvent.click(screen.getByTestId("list-delete-confirm"))

    await waitFor(() => expect(state.push).toHaveBeenCalledWith("/lists"))
    expect(state.deleteList).toHaveBeenCalledWith("list-1", { deleteCatalogItems: false })
  })

  it("ダイアログを開き直すとリストだけ消す選択に戻る", async () => {
    render(<ShoppingListPage />)
    await openDeleteDialog()
    fireEvent.click(screen.getByTestId("list-delete-option-with-items"))
    expect(screen.getByTestId("list-delete-option-with-items")).toBeChecked()

    fireEvent.click(screen.getByTestId("list-delete-cancel"))
    await openDeleteDialog()

    expect(screen.getByTestId("list-delete-option-list-only")).toBeChecked()
    expect(screen.getByTestId("list-delete-option-with-items")).not.toBeChecked()
    expect(state.deleteList).not.toHaveBeenCalled()
  })

  it("メニューの削除に失敗したらダイアログにエラーを出し、リストの画面のまま", async () => {
    state.deleteList.mockRejectedValue(new Error("network"))
    render(<ShoppingListPage />)
    await openDeleteDialog()

    fireEvent.click(screen.getByTestId("list-delete-option-with-items"))
    fireEvent.click(screen.getByTestId("list-delete-confirm"))

    const alert = await screen.findByTestId("list-delete-error")
    expect(alert).toHaveAttribute("role", "alert")
    expect(alert).toHaveTextContent("リストを削除できませんでした。もう一度お試しください")
    expect(state.push).not.toHaveBeenCalled()
    expect(screen.getByTestId("list-delete-confirm")).not.toBeDisabled()
  })

  it("削除の途中は削除するボタンを押せない", async () => {
    let resolveDelete: (value: unknown) => void = () => {}
    state.deleteList.mockReturnValue(new Promise((resolve) => (resolveDelete = resolve)))
    render(<ShoppingListPage />)
    await openDeleteDialog()

    fireEvent.click(screen.getByTestId("list-delete-confirm"))

    await waitFor(() => expect(screen.getByTestId("list-delete-confirm")).toBeDisabled())
    fireEvent.click(screen.getByTestId("list-delete-confirm"))
    expect(state.deleteList).toHaveBeenCalledTimes(1)
    resolveDelete({ success: true })
    await waitFor(() => expect(state.push).toHaveBeenCalledWith("/lists"))
  })
})

describe("チェックの切り替えの失敗（#259）", () => {
  it("チェックの切り替えに失敗するとチェックは元のまま", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    state.checkItem.mockRejectedValue(new Error("internal detail"))
    render(
      <ToastProvider>
        <ShoppingListPage />
      </ToastProvider>
    )

    fireEvent.click(await screen.findByLabelText("牛乳"))

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "チェックを変更できませんでした。もう一度お試しください"
    )
    expect(state.checkItem).toHaveBeenCalledWith("li-milk", true)
    expect(screen.getByLabelText("牛乳")).not.toBeChecked()
    expect(state.refetch).not.toHaveBeenCalled()
  })

  it("チェックの切り替えに成功したら知らせは出さずにリストを読み直す", async () => {
    render(
      <ToastProvider>
        <ShoppingListPage />
      </ToastProvider>
    )

    fireEvent.click(await screen.findByLabelText("牛乳"))

    await waitFor(() => expect(state.refetch).toHaveBeenCalled())
    expect(screen.queryByRole("alert")).toBeNull()
  })
})

describe("リストへの追加の途中の失敗（#259）", () => {
  it("途中で失敗すると、済んだ分を持たせた失敗を返し、リストを読み直す", async () => {
    state.addItemToList.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("internal detail"))
    render(<ShoppingListPage />)
    fireEvent.click(await screen.findByTestId("fab-add-item"))
    await waitFor(() => expect(state.selectorOnSubmit).not.toBeNull())

    const error = await state.selectorOnSubmit!({
      selectedItemIds: ["i1", "i2", "i3"],
      newItems: [{ name: "パン", quantity: 1, tagIds: [] }],
    }).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(PartialSubmitError)
    expect((error as PartialSubmitError).doneItemIds).toEqual(["i1"])
    expect((error as PartialSubmitError).doneNewItemCount).toBe(0)
    expect(state.addItemToList).toHaveBeenCalledTimes(2)
    expect(state.addNewItemToList).not.toHaveBeenCalled()
    expect(state.refetch).toHaveBeenCalled()
  })

  it("新しい商品の途中で失敗すると、済んだ新しい商品の数を返す", async () => {
    state.addNewItemToList.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("internal detail"))
    render(<ShoppingListPage />)
    fireEvent.click(await screen.findByTestId("fab-add-item"))
    await waitFor(() => expect(state.selectorOnSubmit).not.toBeNull())

    const error = await state.selectorOnSubmit!({
      selectedItemIds: ["i1"],
      newItems: [
        { name: "パン", quantity: 1, tagIds: [] },
        { name: "バター", quantity: 1, tagIds: [] },
      ],
    }).catch((e: unknown) => e)

    expect((error as PartialSubmitError).doneItemIds).toEqual(["i1"])
    expect((error as PartialSubmitError).doneNewItemCount).toBe(1)
  })
})
