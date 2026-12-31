import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { ReactNode } from "react"

/**
 * 買い物リストの画面の完了（179b。openspec の shopping「チェック 0 件の完了」）と、
 * メニューからのリストの削除（#191。openspec の shopping「メニューからのリストの削除」）
 *
 * hooks をモックし、ダイアログの選択と完了の失敗の表示を確かめる。
 * 端末の DB・サーバーでの結果は E2E（e2e/shopping.spec.ts・e2e/auth/）で確かめる
 */
const state = vi.hoisted(() => ({
  items: [] as Array<{ id: string; name: string; checked: boolean; quantity: number; memo?: string }>,
  push: vi.fn(),
  replace: vi.fn(),
  updateList: vi.fn(),
  deleteList: vi.fn(),
  finishShopping: vi.fn(),
  checkItem: vi.fn(),
  removeItemFromList: vi.fn(),
  addItemToList: vi.fn(),
  addNewItemToList: vi.fn(),
  appLayoutProps: null as null | Record<string, unknown>,
  selectorOnSubmit: null as null | ((data: { selectedItemIds: string[]; newItems: Array<{ name: string; quantity: number; tagIds: string[] }> }) => Promise<void>),
}))

// オフラインの知らせは ConnectionBanner.test.tsx で確かめる（#62 O9）
vi.mock("@/components/features/sync/ConnectionBanner", () => ({
  ConnectionBanner: () => <div data-testid="connection-banner-slot" />,
}))
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: state.push, replace: state.replace }),
  useSearchParams: () => new URLSearchParams("id=list-1"),
}))
vi.mock("@/components/layouts/AppLayout", () => ({
  AppLayout: ({ children, ...props }: { children: ReactNode } & Record<string, unknown>) => {
    state.appLayoutProps = props
    return <div>{children}</div>
  },
}))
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
  }),
  useItems: () => ({ items: [], isLoading: false }),
  useTags: () => ({ tags: [], isLoading: false }),
  useListMutations: () => ({
    checkItem: state.checkItem,
    removeItemFromList: state.removeItemFromList,
    addItemToList: state.addItemToList,
    addNewItemToList: state.addNewItemToList,
    updateList: state.updateList,
    deleteList: state.deleteList,
    finishShopping: state.finishShopping,
  }),
}))

import ShoppingListPage from "../page"
import { TOAST_DURATION_MS, ToastProvider } from "@/contexts/ToastContext"
import { PartialSubmitError } from "@/components/features/items/partialSubmit"

const entry = (id: string, name: string, checked: boolean) => ({ id, name, checked, quantity: 1 })

/** BottomSheet は開くと 1 フレーム後に表示される */
async function openNoCheckedDialog() {
  fireEvent.click(await screen.findByTestId("complete-button"))
  return screen.findByTestId("no-checked-dialog")
}

beforeEach(() => {
  state.items = [entry("li-milk", "牛乳", false), entry("li-egg", "卵", false)]
  state.push.mockReset()
  state.deleteList.mockReset().mockResolvedValue({ success: true })
  state.finishShopping.mockReset().mockResolvedValue({ historyId: "list-1" })
  state.checkItem.mockReset().mockResolvedValue(undefined)
  state.removeItemFromList.mockReset().mockResolvedValue({ success: true })
  state.addItemToList.mockReset().mockResolvedValue(undefined)
  state.addNewItemToList.mockReset().mockResolvedValue(undefined)
  state.selectorOnSubmit = null
})

afterEach(() => {
  cleanup()
})

describe("オフラインの知らせの置き場所（#62 O9）", () => {
  it("リストの詳細でもヘッダーのバーの下にバナーを置く", async () => {
    render(<ShoppingListPage />)
    await screen.findByTestId("complete-button")
    const header = screen.getByRole("banner")
    expect(header.lastElementChild).toBe(screen.getByTestId("connection-banner-slot"))
  })
})

describe("リストの名前の変更（#299）", () => {
  beforeEach(() => {
    state.updateList.mockReset().mockResolvedValue(undefined)
    vi.spyOn(console, "error").mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("書けない名前は送らず、欄に理由を出す", async () => {
    render(<ShoppingListPage />)
    fireEvent.click(await screen.findByTestId("list-name"))
    const input = screen.getByTestId("list-name-input")
    fireEvent.change(input, { target: { value: "\u200b" } })
    fireEvent.click(screen.getByTestId("list-name-save"))
    expect(input).toHaveAccessibleDescription("見えない文字だけのリスト名は使えません")
    expect(state.updateList).not.toHaveBeenCalled()
  })

  it("保存に失敗したら知らせを出し、入力欄を残す", async () => {
    state.updateList.mockRejectedValue(new Error("internal detail"))
    render(
      <ToastProvider>
        <ShoppingListPage />
      </ToastProvider>
    )
    fireEvent.click(await screen.findByTestId("list-name"))
    fireEvent.change(screen.getByTestId("list-name-input"), { target: { value: "週末" } })
    fireEvent.click(screen.getByTestId("list-name-save"))
    expect(await screen.findByRole("alert")).toHaveTextContent("保存できませんでした")
    expect(screen.getByTestId("list-name-input")).toHaveValue("週末")
  })
})

describe("チェック 0 件の完了（179b）", () => {
  it("チェック 0 件で完了を押すと確認ダイアログを出す", async () => {
    render(<ShoppingListPage />)

    const button = await screen.findByTestId("complete-button")
    expect(button).toHaveTextContent("購入完了 (0件)")
    expect(button).not.toBeDisabled()

    const dialog = await openNoCheckedDialog()
    expect(screen.getByTestId("bottom-sheet-title")).toHaveTextContent("カゴに入れたものがありません")
    expect(dialog).toHaveTextContent("履歴は作らずに、このリストを削除します。リストの商品はどうしますか？")
    expect(screen.getByTestId("no-checked-delete-with-items")).toHaveTextContent("リストの商品ごと削除")
    expect(screen.getByTestId("no-checked-delete-list-only")).toHaveTextContent("リストだけ削除して商品は元に戻す")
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

    fireEvent.click(await screen.findByTestId("complete-button"))

    // 履歴の画面が「元に戻す」の知らせを出せるよう、完了したリストを渡す（#262）
    await waitFor(() => expect(state.push).toHaveBeenCalledWith("/history?completed=list-1"))
    expect(state.finishShopping).toHaveBeenCalledWith("list-1", "買い物")
    expect(screen.queryByTestId("no-checked-dialog")).toBeNull()
  })

  it("完了に失敗したら画面にエラーを出す", async () => {
    state.items = [entry("li-milk", "牛乳", true), entry("li-egg", "卵", false)]
    state.finishShopping.mockRejectedValue(new Error("カゴに入れた商品がありません"))
    render(<ShoppingListPage />)

    fireEvent.click(await screen.findByTestId("complete-button"))

    const alert = await screen.findByTestId("complete-error")
    expect(alert).toHaveAttribute("role", "alert")
    expect(alert).toHaveTextContent("購入完了にできませんでした")
    expect(alert).toHaveTextContent("カゴに入れた商品がありません")
    // リストの画面のまま操作を続けられる
    expect(state.push).not.toHaveBeenCalled()
    expect(screen.getByTestId("complete-button")).not.toBeDisabled()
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

  it("ダイアログを閉じると、フォーカスが「⋮」に戻る", async () => {
    render(<ShoppingListPage />)
    const menuButton = await screen.findByTestId("list-menu-button")
    fireEvent.click(menuButton)
    screen.getByTestId("list-delete-menu").focus()
    fireEvent.click(screen.getByTestId("list-delete-menu"))
    await screen.findByTestId("list-delete-dialog")
    // シートが画面に出てからフォーカスが移るまでに、間があくことがある
    await waitFor(() => expect(screen.getByRole("dialog")).toHaveFocus())
    fireEvent.click(screen.getByTestId("bottom-sheet-close"))
    expect(menuButton).toHaveFocus()
  })

  it("メニューの削除のダイアログは商品の扱いを選ばせる", async () => {
    render(<ShoppingListPage />)
    const dialog = await openDeleteDialog()

    expect(dialog).toHaveTextContent("このリストを削除しますか？")
    expect(dialog).toHaveTextContent("リストの商品（2件）はどうしますか？")
    expect(dialog).toHaveTextContent("リストだけ削除して商品は元に戻す")
    expect(dialog).toHaveTextContent("買いたいものの一覧に戻ります")
    expect(dialog).toHaveTextContent("リストの商品ごと削除")
    expect(dialog).toHaveTextContent("同じ名前のまだ買っていない商品も削除します。買った商品と履歴は残ります")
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
  })

  it("チェックの切り替えに成功したら知らせは出さない", async () => {
    render(
      <ToastProvider>
        <ShoppingListPage />
      </ToastProvider>
    )

    const checkbox = await screen.findByLabelText("牛乳")
    await act(async () => void fireEvent.click(checkbox))

    expect(state.checkItem).toHaveBeenCalledWith("li-milk", true)
    expect(screen.queryByRole("alert")).toBeNull()
  })
})

describe("リストへの追加の途中の失敗（#259）", () => {
  it("途中で失敗すると、済んだ分を持たせた失敗を返す", async () => {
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

/** 「外す」の取り消し（#257。openspec の list-detail「リストから外した商品を元に戻す」） */
describe("リストから外した商品を元に戻す（#257）", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  function renderWithToast() {
    return render(
      <ToastProvider>
        <ShoppingListPage />
      </ToastProvider>
    )
  }

  async function removeButtonOf(name: string) {
    return screen.findByRole("button", { name: `「${name}」をリストから外す` })
  }

  /** 描いたあとに、実時間では進まない偽のタイマーに切り替える（境目の時間を確かめるテスト用） */
  function useStrictFakeTimers() {
    vi.useRealTimers()
    vi.useFakeTimers()
  }

  async function advance(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })
  }

  it("外すと商品が一覧から消えて元に戻すの知らせが出る", async () => {
    renderWithToast()
    fireEvent.click(await removeButtonOf("牛乳"))

    expect(screen.queryByText("牛乳")).toBeNull()
    expect(screen.getByTestId("progress-bar")).toHaveTextContent("0/1")
    expect(screen.getByRole("status")).toHaveTextContent("「牛乳」をリストから外しました")
    expect(screen.getByTestId("toast-action")).toHaveTextContent("元に戻す")
    expect(state.removeItemFromList).not.toHaveBeenCalled()
  })

  it("元に戻すを押すと何も書かずに商品が戻る", async () => {
    state.items = [entry("li-milk", "牛乳", true), entry("li-egg", "卵", false)]
    renderWithToast()
    fireEvent.click(await removeButtonOf("牛乳"))
    expect(screen.queryByText("牛乳")).toBeNull()

    fireEvent.click(screen.getByTestId("toast-action"))

    // チェック済みのまま「カゴに入れた」に戻る
    expect(within(screen.getByTestId("checked-list")).getByText("牛乳")).toBeInTheDocument()
    await advance(TOAST_DURATION_MS * 2)
    expect(state.removeItemFromList).not.toHaveBeenCalled()
  })

  it("知らせが消えるとリストから外す", async () => {
    renderWithToast()
    const button = await removeButtonOf("牛乳")
    // 境目（5 秒の 1ms 前）を確かめるので、実時間では進まない偽のタイマーにする（CI の遅さで時計がずれないため）
    useStrictFakeTimers()
    fireEvent.click(button)

    await advance(TOAST_DURATION_MS - 1)
    expect(state.removeItemFromList).not.toHaveBeenCalled()
    await advance(1)
    expect(state.removeItemFromList).toHaveBeenCalledTimes(1)
    expect(state.removeItemFromList).toHaveBeenCalledWith("li-milk")
    expect(screen.queryByTestId("toast")).toBeNull()
    expect(screen.queryByText("牛乳")).toBeNull()
    await advance(TOAST_DURATION_MS)
    expect(state.removeItemFromList).toHaveBeenCalledTimes(1)
  })

  it("続けて別の商品を外すと前の商品はすぐ外す", async () => {
    renderWithToast()
    fireEvent.click(await removeButtonOf("牛乳"))
    fireEvent.click(await removeButtonOf("卵"))

    expect(state.removeItemFromList).toHaveBeenCalledTimes(1)
    expect(state.removeItemFromList).toHaveBeenCalledWith("li-milk")
    expect(screen.getByRole("status")).toHaveTextContent("「卵」をリストから外しました")

    // 「元に戻す」は後の「卵」だけを戻す
    fireEvent.click(screen.getByTestId("toast-action"))
    expect(screen.getByText("卵")).toBeInTheDocument()
    expect(screen.queryByText("牛乳")).toBeNull()
    await advance(TOAST_DURATION_MS * 2)
    expect(state.removeItemFromList).toHaveBeenCalledTimes(1)
  })

  it("外すのを待っている間に購入完了すると先に外してから完了する", async () => {
    state.items = [entry("li-milk", "牛乳", true), entry("li-egg", "卵", true)]
    // 外す書き込みを止めておき、終わる前に完了が呼ばれないことを確かめる
    let resolveRemove: (v: { success: boolean }) => void = () => {}
    state.removeItemFromList.mockReturnValue(new Promise((resolve) => (resolveRemove = resolve)))
    renderWithToast()
    fireEvent.click(await removeButtonOf("牛乳"))
    expect(screen.getByTestId("complete-button")).toHaveTextContent("購入完了 (1件)")

    fireEvent.click(screen.getByTestId("complete-button"))
    // 書き込み中の二度押しも完了を呼ばない
    fireEvent.click(screen.getByTestId("complete-button"))
    await advance(10)
    expect(state.removeItemFromList).toHaveBeenCalledWith("li-milk")
    expect(state.finishShopping).not.toHaveBeenCalled()

    await act(async () => resolveRemove({ success: true }))

    await waitFor(() => expect(state.push).toHaveBeenCalledWith("/history?completed=list-1"))
    expect(state.finishShopping).toHaveBeenCalledTimes(1)
    expect(state.removeItemFromList).toHaveBeenCalledTimes(1)
  })

  it("書き込み中の外すがあるときに別の商品を外して完了しても、両方の書き込みを待つ", async () => {
    state.items = [entry("li-milk", "牛乳", true), entry("li-egg", "卵", true), entry("li-bread", "パン", true)]
    let resolveMilk: (v: { success: boolean }) => void = () => {}
    state.removeItemFromList.mockImplementation((id: string) =>
      id === "li-milk" ? new Promise((resolve) => (resolveMilk = resolve)) : Promise.resolve({ success: true })
    )
    renderWithToast()
    fireEvent.click(await removeButtonOf("牛乳"))
    // 「卵」を外すと「牛乳」の書き込みが始まる（まだ終わらない）
    fireEvent.click(await removeButtonOf("卵"))

    fireEvent.click(screen.getByTestId("complete-button"))
    await advance(10)
    expect(state.removeItemFromList).toHaveBeenCalledWith("li-egg")
    expect(state.finishShopping).not.toHaveBeenCalled()

    await act(async () => resolveMilk({ success: true }))
    await waitFor(() => expect(state.finishShopping).toHaveBeenCalledTimes(1))
  })

  it("前倒しで外したら元に戻すの知らせを閉じる", async () => {
    renderWithToast()
    fireEvent.click(await removeButtonOf("牛乳"))
    expect(screen.getByTestId("toast-action")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("back-button"))

    await waitFor(() => expect(state.push).toHaveBeenCalledWith("/lists"))
    expect(screen.queryByTestId("toast")).toBeNull()
  })

  it("同じ商品をスワイプとボタンで続けて外しても 1 回だけ外す", async () => {
    renderWithToast()
    const button = await removeButtonOf("牛乳")
    fireEvent.click(button)
    fireEvent.click(button)
    await advance(TOAST_DURATION_MS)
    expect(state.removeItemFromList).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("外すのを待っている間に外す書き込みが失敗したら完了しない", async () => {
    state.items = [entry("li-milk", "牛乳", true), entry("li-egg", "卵", true)]
    state.removeItemFromList.mockRejectedValue(new Error("network"))
    renderWithToast()
    fireEvent.click(await removeButtonOf("牛乳"))

    fireEvent.click(screen.getByTestId("complete-button"))

    expect(await screen.findByRole("alert")).toHaveTextContent("リストから外せませんでした")
    expect(state.finishShopping).not.toHaveBeenCalled()
    expect(state.push).not.toHaveBeenCalled()
    expect(screen.getByText("牛乳")).toBeInTheDocument()
  })

  it("外すのを待っている間に戻る矢印を押すと外してから一覧に移る", async () => {
    renderWithToast()
    fireEvent.click(await removeButtonOf("牛乳"))

    fireEvent.click(screen.getByTestId("back-button"))

    await waitFor(() => expect(state.push).toHaveBeenCalledWith("/lists"))
    expect(state.removeItemFromList).toHaveBeenCalledWith("li-milk")
  })

  it("外すのを待っている間に画面を離れると外す", async () => {
    const { unmount } = renderWithToast()
    fireEvent.click(await removeButtonOf("牛乳"))

    unmount()

    expect(state.removeItemFromList).toHaveBeenCalledTimes(1)
    expect(state.removeItemFromList).toHaveBeenCalledWith("li-milk")
  })

  it("外すのを待っている間にメニューから削除を開くと先に外す", async () => {
    renderWithToast()
    fireEvent.click(await removeButtonOf("牛乳"))

    fireEvent.click(screen.getByTestId("list-menu-button"))
    fireEvent.click(screen.getByTestId("list-delete-menu"))

    await screen.findByTestId("list-delete-dialog")
    expect(state.removeItemFromList).toHaveBeenCalledWith("li-milk")
  })

  it("外す書き込みに失敗すると商品が一覧に戻る", async () => {
    state.removeItemFromList.mockRejectedValue(new Error("network"))
    renderWithToast()
    fireEvent.click(await removeButtonOf("牛乳"))

    await advance(TOAST_DURATION_MS)

    expect(await screen.findByRole("alert")).toHaveTextContent("リストから外せませんでした")
    expect(screen.getByText("牛乳")).toBeInTheDocument()
  })

  it("最後の商品を外してもダイアログは出さない", async () => {
    state.items = [entry("li-milk", "牛乳", false)]
    renderWithToast()
    fireEvent.click(await removeButtonOf("牛乳"))
    await advance(TOAST_DURATION_MS)
    expect(state.removeItemFromList).toHaveBeenCalledTimes(1)

    expect(screen.queryByText("リストが空になりました")).toBeNull()
    expect(screen.queryByTestId("complete-bar")).toBeNull()
    fireEvent.click(screen.getByTestId("empty-list-delete-button"))
    expect(await screen.findByTestId("list-delete-dialog")).toHaveTextContent("このリストを削除しますか？")
  })

  it("外すボタンで外せる", async () => {
    renderWithToast()
    const button = await removeButtonOf("卵")
    expect(button).toHaveTextContent("外す")

    fireEvent.click(button)

    expect(screen.queryByText("卵")).toBeNull()
    expect(screen.getByTestId("toast-action")).toHaveTextContent("元に戻す")
  })

  it("外すボタンはキーボードで押せる", async () => {
    renderWithToast()
    const button = await removeButtonOf("牛乳")
    // ネイティブの button なので Tab で移れて、Enter・Space で押せる（押す操作は E2E で確かめる）
    expect(button.tagName).toBe("BUTTON")
    expect(button).toHaveAttribute("type", "button")
    expect(button).not.toHaveAttribute("tabindex", "-1")
    button.focus()
    expect(button).toHaveFocus()
  })

  it("スワイプで外しても同じく元に戻すの知らせが出る", async () => {
    renderWithToast()
    const row = (await screen.findByText("牛乳")).closest("li") as HTMLElement
    const content = row.querySelector("[style*='translateX']") as HTMLElement
    fireEvent.touchStart(content, { touches: [{ clientX: 300, clientY: 100 }] })
    fireEvent.touchMove(content, { touches: [{ clientX: 150, clientY: 102 }] })
    fireEvent.touchEnd(content)
    await advance(200)

    expect(screen.queryByText("牛乳")).toBeNull()
    expect(screen.getByRole("status")).toHaveTextContent("「牛乳」をリストから外しました")
    expect(state.removeItemFromList).not.toHaveBeenCalled()
  })
})

/** 下に固定した購入完了のボタン（#262。openspec の list-detail「画面の下に固定した購入完了のボタン」） */
describe("画面の下に固定した購入完了のボタン（#262）", () => {
  it("購入完了のボタンは件数つきで画面の下に固定される", async () => {
    state.items = [entry("a", "牛乳", true), entry("b", "卵", true), entry("c", "パン", false)]
    render(<ShoppingListPage />)

    const bar = await screen.findByTestId("complete-bar")
    expect(bar).toHaveClass("fixed", "bottom-0")
    expect(within(bar).getAllByRole("button")).toHaveLength(1)
    expect(screen.getAllByTestId("complete-button")).toHaveLength(1)
    expect(screen.getByTestId("complete-button")).toHaveTextContent("購入完了 (2件)")
  })

  it("全部チェックしても一部でも同じボタン", async () => {
    state.items = [entry("a", "牛乳", true), entry("b", "卵", false)]
    const { unmount } = render(<ShoppingListPage />)
    const partialClass = (await screen.findByTestId("complete-button")).className
    unmount()

    state.items = [entry("a", "牛乳", true), entry("b", "卵", true)]
    render(<ShoppingListPage />)
    const all = await screen.findByTestId("complete-button")
    expect(all).toHaveTextContent("購入完了 (2件)")
    expect(all.className).toBe(partialClass)
    expect(screen.getByTestId("all-checked-message")).toHaveTextContent("すべてカゴに入れました！")
  })

  it("未チェックの商品があるときは戻ることを伝える", async () => {
    state.items = [entry("a", "牛乳", true), entry("b", "卵", false), entry("c", "パン", false)]
    render(<ShoppingListPage />)

    expect(await screen.findByTestId("complete-unchecked-note")).toHaveTextContent(
      "未チェックの 2 件は「買いたいもの」に戻ります"
    )
  })

  it("全部チェックしたときは戻ることを伝えない", async () => {
    state.items = [entry("a", "牛乳", true)]
    render(<ShoppingListPage />)
    await screen.findByTestId("complete-button")
    expect(screen.queryByTestId("complete-unchecked-note")).toBeNull()
  })

  it("商品がないときは購入完了のボタンを出さない", async () => {
    state.items = []
    render(<ShoppingListPage />)
    await screen.findByText("商品がありません")
    expect(screen.queryByTestId("complete-bar")).toBeNull()
    expect(screen.queryByTestId("complete-button")).toBeNull()
  })

  it("購入完了のバーがあるとき追加のボタンはバーの上に置く", async () => {
    render(<ShoppingListPage />)
    await screen.findByTestId("complete-bar")
    expect(screen.getByTestId("fab-add-item").className).toContain("bottom-[calc(7rem+env(safe-area-inset-bottom))]")
    expect(state.appLayoutProps).toMatchObject({ hasFab: true, hasBottomBar: true })
  })

  it("商品がないリストの詳細の追加のボタンはホームバーの上に置く", async () => {
    state.items = []
    render(<ShoppingListPage />)
    await screen.findByText("商品がありません")
    // ホームバーの上に置く（#295）
    expect(screen.getByTestId("fab-add-item")).toHaveClass("bottom-[calc(1.5rem+env(safe-area-inset-bottom))]")
    expect(screen.getByTestId("fab-add-item")).not.toHaveClass("bottom-6")
    expect(state.appLayoutProps).toMatchObject({ hasFab: true, hasBottomBar: false })
  })
})

describe("リストの詳細のヘッダーの戻る矢印（#262）", () => {
  it("ヘッダーの左は戻る矢印でリストの一覧へ移る", async () => {
    render(<ShoppingListPage />)
    const back = await screen.findByTestId("back-button")
    expect(back).toHaveAttribute("aria-label", "戻る")
    expect(back.querySelector("svg")).toHaveClass("lucide-arrow-left")

    fireEvent.click(back)

    await waitFor(() => expect(state.push).toHaveBeenCalledWith("/lists"))
  })
})

describe("進み具合・チェックボックス・用語（#264）", () => {
  it("リストの詳細の進み具合はカゴに入れた件数を progressbar で伝える", async () => {
    state.items = [entry("a", "牛乳", true), entry("b", "卵", false), entry("c", "パン", false)]
    render(<ShoppingListPage />)
    const bar = await screen.findByRole("progressbar", { name: "カゴに入れた" })
    expect(bar).toHaveAttribute("aria-valuenow", "1")
    expect(bar).toHaveAttribute("aria-valuemin", "0")
    expect(bar).toHaveAttribute("aria-valuemax", "3")
    expect(bar).toHaveAttribute("aria-valuetext", "3 件中 1 件")
    const progress = screen.getByTestId("progress-bar")
    expect(progress).toHaveTextContent("カゴに入れた")
    expect(progress).toHaveTextContent("1/3")
    expect(progress).not.toHaveTextContent("進捗")
  })

  it("商品がないリストでは進み具合のバーに progressbar の役割を付けない", async () => {
    state.items = []
    render(<ShoppingListPage />)
    await screen.findByText("商品がありません")
    expect(screen.queryByRole("progressbar")).toBeNull()
    expect(screen.getByTestId("progress-bar")).toHaveTextContent("0/0")
  })

  it("リストの詳細の商品のチェックボックスは商品名で見つかる", async () => {
    state.items = [{ ...entry("a", "牛乳", false), quantity: 2 }, entry("b", "卵", true)]
    render(<ShoppingListPage />)
    const milk = await screen.findByRole("checkbox", { name: "牛乳 ×2" })
    const egg = screen.getByRole("checkbox", { name: "卵" })
    expect(milk.id).not.toBe("")
    expect(milk.id).not.toBe(egg.id)
    expect(screen.queryByText(/x2/)).toBeNull()
  })

  it("リストの詳細の追加のボタンとシートは商品と呼ぶ", async () => {
    render(<ShoppingListPage />)
    fireEvent.click(await screen.findByRole("button", { name: "商品を追加" }))
    expect(await screen.findByTestId("bottom-sheet-title")).toHaveTextContent("商品を追加")
    expect(screen.queryByText(/アイテム/)).toBeNull()
  })
})

describe("リストの詳細のヘッダーとメモ（#295）", () => {
  it("リストの詳細のヘッダーも下の画面の形にそろう", async () => {
    const { container } = render(<ShoppingListPage />)
    await screen.findByTestId("back-button")
    const header = container.querySelector("header")!
    expect(header).toHaveClass("bg-[var(--theme-bar)]")
    expect(header.className).toMatch(/pt-\[env\(safe-area-inset-top\)\]/)
    expect(header.className).not.toMatch(/(^|\s)border-b(\s|$)/)
    expect(screen.getByTestId("back-button")).toHaveClass("h-11", "w-11")

    // リストの名前を押すと今までどおり名前の入力に変わる
    fireEvent.click(screen.getByTestId("list-name"))
    expect(screen.getByTestId("list-name-input")).toHaveValue("買い物")
  })

  it("リストの詳細の戻るとメニューは押すと反応する", async () => {
    render(<ShoppingListPage />)
    const back = await screen.findByTestId("back-button")
    const menu = screen.getByTestId("list-menu-button")
    for (const button of [back, menu]) {
      expect(button.className).toMatch(/active:/)
      expect(button.className).toMatch(/focus-visible:ring/)
    }
    expect(menu).toHaveClass("h-11", "w-11")
  })

  it("リストの詳細の商品のメモは選べる", async () => {
    state.items = [
      { ...entry("a", "牛乳", false), memo: "特売の日に" },
      { ...entry("b", "卵", true), memo: "特売の日に" },
    ]
    render(<ShoppingListPage />)
    await screen.findByTestId("unchecked-section")
    const memos = screen.getAllByText("特売の日に")
    expect(memos).toHaveLength(2)
    for (const memo of memos) {
      expect(memo.closest(".selectable")).not.toBeNull()
    }
  })
})
