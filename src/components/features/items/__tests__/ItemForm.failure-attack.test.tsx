import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react"

const h = vi.hoisted(() => ({ createItem: vi.fn(), updateItem: vi.fn(), deleteItem: vi.fn() }))

vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: null }) }))
vi.mock("@/hooks/data", () => ({
  useGroups: () => ({ groups: [], isLoading: false }),
  useTags: () => ({ tags: [], isLoading: false }),
  useItemMutations: () => ({
    createItem: h.createItem, updateItem: h.updateItem, deleteItem: h.deleteItem,
    isCreating: false, isUpdating: false, isDeleting: false,
  }),
  useTagMutations: () => ({ createTag: vi.fn() }),
}))
vi.mock("../OGPPreview", () => ({ OGPPreview: () => null }))

import { ItemForm } from "../ItemForm"
import { ToastProvider } from "@/contexts/ToastContext"
import type { ShoppingItem } from "@/lib/db"

const existing: ShoppingItem = {
  id: "item-1", name: "牛乳", quantity: 2, memo: "", tagIds: [], groupId: undefined,
  createdAt: new Date(), updatedAt: new Date(),
}
const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } })
const wrap = (ui: React.ReactElement) => render(<ToastProvider>{ui}</ToastProvider>)

beforeEach(() => {
  vi.resetAllMocks()
  vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => vi.useRealTimers())

describe("ItemForm 失敗の知らせ (attack)", () => {
  it("失敗のあとに押し直して成功すると閉じて、失敗の知らせは新たに出ない", async () => {
    h.createItem.mockRejectedValueOnce(new Error("x")).mockResolvedValueOnce({ id: "n" })
    const onClose = vi.fn()
    wrap(<ItemForm onClose={onClose} />)
    type("item-name-input", "卵")
    fireEvent.click(screen.getByTestId("item-submit"))
    await screen.findByRole("alert")
    await waitFor(() => expect(screen.getByTestId("item-submit")).not.toBeDisabled())
    fireEvent.click(screen.getByTestId("item-submit"))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(h.createItem).toHaveBeenCalledTimes(2)
  })

  it("保存の最中に二度押ししても作成は 1 回だけ", async () => {
    let reject!: (e: Error) => void
    h.createItem.mockImplementation(() => new Promise((_, rj) => { reject = rj }))
    wrap(<ItemForm onClose={vi.fn()} />)
    type("item-name-input", "卵")
    fireEvent.click(screen.getByTestId("item-submit"))
    fireEvent.click(screen.getByTestId("item-submit"))
    expect(h.createItem).toHaveBeenCalledTimes(1)
    await act(async () => reject(new Error("x")))
    expect(await screen.findByRole("alert")).toBeInTheDocument()
  })

  it("2 回続けて失敗しても知らせは 1 つで、2 回目の失敗から 5 秒出る", async () => {
    h.createItem.mockRejectedValue(new Error("x"))
    wrap(<ItemForm onClose={vi.fn()} />)
    type("item-name-input", "卵")
    fireEvent.click(screen.getByTestId("item-submit"))
    await screen.findByRole("alert")
    await waitFor(() => expect(screen.getByTestId("item-submit")).not.toBeDisabled())
    vi.useFakeTimers()
    fireEvent.click(screen.getByTestId("item-submit"))
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(screen.getAllByRole("alert")).toHaveLength(1)
    act(() => vi.advanceTimersByTime(4900))
    expect(screen.getByRole("alert")).toBeInTheDocument()
    act(() => vi.advanceTimersByTime(200))
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("更新の失敗: オフラインの文言と、サーバーのメッセージ・スタックを出さない", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false)
    const err = new Error("SECRET-SQL: select * from users")
    err.stack = "at secret.ts:1"
    h.updateItem.mockRejectedValue(err)
    wrap(<ItemForm item={existing} onClose={vi.fn()} />)
    type("item-name-input", "豆乳")
    fireEvent.click(screen.getByTestId("item-submit"))
    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent("オフラインのため保存できませんでした。通信できるところでもう一度お試しください")
    expect(document.body.textContent).not.toMatch(/SECRET|secret\.ts/)
  })

  it("削除の失敗: オフラインの文言", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false)
    h.deleteItem.mockRejectedValue("文字列で reject")
    wrap(<ItemForm item={existing} onClose={vi.fn()} />)
    fireEvent.click(screen.getByTestId("item-delete-button"))
    fireEvent.click(await screen.findByTestId("item-delete-confirm-yes"))
    expect(await screen.findByRole("alert")).toHaveTextContent("オフラインのため削除できませんでした")
  })

  it("トーストが出ている間にフォームがアンマウントされても例外にならず、知らせは残る", async () => {
    h.createItem.mockRejectedValue(new Error("x"))
    const { rerender } = wrap(<ItemForm onClose={vi.fn()} />)
    type("item-name-input", "卵")
    fireEvent.click(screen.getByTestId("item-submit"))
    await screen.findByRole("alert")
    rerender(<ToastProvider>{null}</ToastProvider>)
    expect(screen.getByRole("alert")).toBeInTheDocument()
  })

  it("保存の途中でアンマウントされたあとに失敗しても、知らせは出る", async () => {
    let reject!: (e: Error) => void
    h.createItem.mockImplementation(() => new Promise((_, rj) => { reject = rj }))
    const { rerender } = wrap(<ItemForm onClose={vi.fn()} />)
    type("item-name-input", "卵")
    fireEvent.click(screen.getByTestId("item-submit"))
    rerender(<ToastProvider>{null}</ToastProvider>)
    await act(async () => reject(new Error("x")))
    expect(await screen.findByRole("alert")).toHaveTextContent("保存できませんでした")
  })
})
