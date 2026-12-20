import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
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
  removeItemFromList: vi.fn(),
  addItemToList: vi.fn(),
  addNewItemToList: vi.fn(),
  appLayoutProps: null as null | Record<string, unknown>,
  selectorOnSubmit: null as null | ((data: { selectedItemIds: string[]; newItems: Array<{ name: string; quantity: number; tagIds: string[] }> }) => Promise<void>),
}))

// オフラインの知らせは ConnectionBanner.test.tsx で確かめる（#62 O9）
vi.mock("@/components/features/sync/ConnectionBanner", () => ({ ConnectionBanner: () => null }))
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
    refetch: state.refetch,
  }),
  useItems: () => ({ items: [], isLoading: false }),
  useTags: () => ({ tags: [], isLoading: false }),
  useListMutations: () => ({
    checkItem: state.checkItem,
    removeItemFromList: state.removeItemFromList,
    addItemToList: state.addItemToList,
    addNewItemToList: state.addNewItemToList,
    updateList: vi.fn(),
    deleteList: state.deleteList,
    finishShopping: state.finishShopping,
  }),
}))

import ShoppingListPage from "../page"
import { TOAST_DURATION_MS, ToastProvider } from "@/contexts/ToastContext"

const entry = (id: string, name: string, checked: boolean) => ({ id, name, checked, quantity: 1 })

beforeEach(() => {
  state.items = [entry("li-milk", "牛乳", false), entry("li-egg", "卵", false)]
  state.push.mockReset()
  state.refetch.mockReset()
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


describe("外すの書き込みを遅らせる処理の境界（攻撃）", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.spyOn(console, "error").mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  const renderWithToast = () =>
    render(
      <ToastProvider>
        <ShoppingListPage />
      </ToastProvider>
    )
  const removeButtonOf = (name: string) =>
    screen.findByRole("button", { name: `「${name}」をリストから外す` })
  const advance = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })
  }

  it("外して元に戻したあとに同じ商品をまた外しても、書き込みは 1 回だけ", async () => {
    renderWithToast()
    const first = await removeButtonOf("牛乳")
    // 境目の時間を確かめるので、実時間では進まない偽のタイマーにする（CI の遅さで時計がずれないため）
    vi.useRealTimers()
    vi.useFakeTimers()
    fireEvent.click(first)
    fireEvent.click(screen.getByTestId("toast-action"))
    await advance(1000)
    fireEvent.click(screen.getByRole("button", { name: "「牛乳」をリストから外す" }))
    // 最初の外すのタイマー（残り 4 秒）では書かない
    await advance(TOAST_DURATION_MS - 1000)
    expect(state.removeItemFromList).not.toHaveBeenCalled()
    await advance(1000)
    expect(state.removeItemFromList).toHaveBeenCalledTimes(1)
    await advance(TOAST_DURATION_MS * 2)
    expect(state.removeItemFromList).toHaveBeenCalledTimes(1)
  })

  it("3 つ続けて素早く外すと、それぞれ 1 回ずつ書き、取りこぼさない", async () => {
    state.items = [entry("a", "あ", false), entry("b", "い", false), entry("c", "う", false)]
    renderWithToast()
    fireEvent.click(await removeButtonOf("あ"))
    fireEvent.click(await removeButtonOf("い"))
    fireEvent.click(await removeButtonOf("う"))
    await advance(TOAST_DURATION_MS * 2)
    expect(state.removeItemFromList.mock.calls.map((c) => c[0]).sort()).toEqual(["a", "b", "c"])
  })

  it("前の商品の書き込みが失敗しても、後の商品は 1 回だけ書かれ、前の商品は一覧に戻る", async () => {
    state.removeItemFromList.mockImplementation(async (id: string) => {
      if (id === "li-milk") throw new Error("offline")
      return { success: true }
    })
    renderWithToast()
    fireEvent.click(await removeButtonOf("牛乳"))
    fireEvent.click(await removeButtonOf("卵"))
    await advance(10)
    expect(screen.getByText("牛乳")).toBeInTheDocument()
    await advance(TOAST_DURATION_MS * 2)
    const ids = state.removeItemFromList.mock.calls.map((c) => c[0])
    expect(ids.filter((i) => i === "li-egg")).toHaveLength(1)
    expect(ids.filter((i) => i === "li-milk")).toHaveLength(1)
  })

  it("タイマーで書いたあとに購入完了しても、同じ商品を二重に書かない", async () => {
    state.items = [entry("li-milk", "牛乳", true), entry("li-egg", "卵", true)]
    renderWithToast()
    fireEvent.click(await removeButtonOf("牛乳"))
    await advance(TOAST_DURATION_MS)
    fireEvent.click(await screen.findByTestId("complete-button"))
    await advance(10)
    expect(state.removeItemFromList).toHaveBeenCalledTimes(1)
    expect(state.finishShopping).toHaveBeenCalledTimes(1)
  })

  it("外す書き込みの途中で購入完了を押しても、書き込みが終わってから完了する", async () => {
    state.items = [entry("li-milk", "牛乳", true), entry("li-egg", "卵", true), entry("li-tea", "茶", true)]
    let resolveMilk: () => void = () => {}
    const order: string[] = []
    state.removeItemFromList.mockImplementation((id: string) => {
      if (id !== "li-milk") return Promise.resolve({ success: true })
      return new Promise((resolve) => {
        resolveMilk = () => {
          order.push("remove-milk-done")
          resolve({ success: true })
        }
      })
    })
    state.finishShopping.mockImplementation(async () => {
      order.push("finish")
      return { historyId: "list-1" }
    })
    renderWithToast()
    fireEvent.click(await removeButtonOf("牛乳"))
    // 卵を外すと牛乳の書き込みが始まる（まだ終わらない）
    fireEvent.click(await removeButtonOf("卵"))
    fireEvent.click(await screen.findByTestId("complete-button"))
    await advance(50)
    expect(order).not.toContain("finish")
    resolveMilk()
    await advance(50)
    expect(order.indexOf("remove-milk-done")).toBeLessThan(order.indexOf("finish"))
  })

  it("購入完了のボタンを続けて 2 回押しても、完了は 1 回だけ", async () => {
    state.items = [entry("li-milk", "牛乳", true)]
    state.finishShopping.mockImplementation(() => new Promise(() => {}))
    renderWithToast()
    const button = await screen.findByTestId("complete-button")
    fireEvent.click(button)
    await advance(50)
    fireEvent.click(button)
    await advance(50)
    expect(state.finishShopping).toHaveBeenCalledTimes(1)
  })

  it("アンマウントで待っている外すを 1 回だけ書き、そのあとタイマーで二重に書かない", async () => {
    const { unmount } = renderWithToast()
    fireEvent.click(await removeButtonOf("牛乳"))
    unmount()
    expect(state.removeItemFromList).toHaveBeenCalledTimes(1)
    await advance(TOAST_DURATION_MS * 2)
    expect(state.removeItemFromList).toHaveBeenCalledTimes(1)
  })

  it("アンマウントでの書き込みが失敗しても例外を外に出さない", async () => {
    state.removeItemFromList.mockRejectedValue(new Error("offline"))
    const unhandled = vi.fn()
    process.on("unhandledRejection", unhandled)
    const { unmount } = renderWithToast()
    fireEvent.click(await removeButtonOf("牛乳"))
    expect(() => unmount()).not.toThrow()
    await advance(50)
    process.off("unhandledRejection", unhandled)
    expect(unhandled).not.toHaveBeenCalled()
  })

  it("元に戻したあとにアンマウントしても何も書かない", async () => {
    const { unmount } = renderWithToast()
    fireEvent.click(await removeButtonOf("牛乳"))
    fireEvent.click(screen.getByTestId("toast-action"))
    unmount()
    await advance(TOAST_DURATION_MS * 2)
    expect(state.removeItemFromList).not.toHaveBeenCalled()
  })
})
