import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import type { ReactElement } from "react"

const h = vi.hoisted(() => ({
  createItem: vi.fn(),
  updateItem: vi.fn(),
  deleteItem: vi.fn(),
  createTag: vi.fn(),
}))

vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: null }) }))
vi.mock("@/hooks/data", () => ({
  useGroups: () => ({ groups: [], isLoading: false }),
  useTags: () => ({ tags: [{ id: "t1", name: "食品" }], isLoading: false }),
  useItemMutations: () => ({
    createItem: h.createItem,
    updateItem: h.updateItem,
    deleteItem: h.deleteItem,
    isCreating: false,
    isUpdating: false,
    isDeleting: false,
  }),
  useTagMutations: () => ({ createTag: h.createTag }),
}))
vi.mock("../OGPPreview", () => ({ OGPPreview: () => null }))

import { ItemForm } from "../ItemForm"
import { ToastProvider } from "@/contexts/ToastContext"
import type { ShoppingItem } from "@/lib/db"

const existing: ShoppingItem = {
  id: "item-1", name: "牛乳", quantity: 2, memo: "低脂肪", tagIds: [], groupId: undefined,
  createdAt: new Date(), updatedAt: new Date(),
}

const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } })
const renderWithToast = (ui: ReactElement) => render(<ToastProvider>{ui}</ToastProvider>)

beforeEach(() => {
  vi.resetAllMocks()
  vi.spyOn(console, "error").mockImplementation(() => {})
  h.createItem.mockRejectedValue(new Error("internal detail"))
  h.updateItem.mockRejectedValue(new Error("internal detail"))
  h.deleteItem.mockRejectedValue(new Error("internal detail"))
  h.createTag.mockRejectedValue(new Error("internal detail"))
})

describe("ItemForm: 失敗の知らせ (#259)", () => {
  it("商品の追加に失敗するとシートは開いたままで入力が残る", async () => {
    const onClose = vi.fn()
    renderWithToast(<ItemForm onClose={onClose} />)
    type("item-name-input", "卵")
    type("item-memo-input", "L サイズ")
    fireEvent.click(screen.getByTestId("quantity-increase"))
    fireEvent.click(screen.getByTestId("item-submit"))

    expect(await screen.findByRole("alert")).toHaveTextContent("保存できませんでした。もう一度お試しください")
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByTestId("item-name-input")).toHaveValue("卵")
    expect(screen.getByTestId("item-memo-input")).toHaveValue("L サイズ")
    expect(screen.getByTestId("quantity-display")).toHaveTextContent("2")
    await waitFor(() => expect(screen.getByTestId("item-submit")).not.toBeDisabled())
  })

  it("続けて追加するときに失敗すると入力が消えない", async () => {
    const onClose = vi.fn()
    renderWithToast(<ItemForm onClose={onClose} allowContinue />)
    type("item-name-input", "卵")
    type("item-memo-input", "L サイズ")
    fireEvent.click(screen.getByTestId("quantity-increase"))
    fireEvent.click(screen.getByTestId("item-add-continue"))

    expect(await screen.findByRole("alert")).toHaveTextContent("保存できませんでした。もう一度お試しください")
    expect(screen.getByTestId("item-name-input")).toHaveValue("卵")
    expect(screen.getByTestId("item-memo-input")).toHaveValue("L サイズ")
    expect(screen.getByTestId("quantity-display")).toHaveTextContent("2")
    expect(onClose).not.toHaveBeenCalled()
  })

  it("商品の更新に失敗するとシートは開いたまま", async () => {
    const onClose = vi.fn()
    renderWithToast(<ItemForm item={existing} onClose={onClose} />)
    type("item-name-input", "豆乳")
    fireEvent.click(screen.getByTestId("item-submit"))

    expect(await screen.findByRole("alert")).toHaveTextContent("保存できませんでした。もう一度お試しください")
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByTestId("item-name-input")).toHaveValue("豆乳")
  })

  it("商品の削除に失敗するとシートは開いたまま", async () => {
    const onClose = vi.fn()
    const onDeleted = vi.fn()
    renderWithToast(<ItemForm item={existing} onClose={onClose} onDeleted={onDeleted} />)
    fireEvent.click(screen.getByTestId("item-delete-button"))
    fireEvent.click(screen.getByTestId("item-delete-confirm-yes"))

    expect(await screen.findByRole("alert")).toHaveTextContent("削除できませんでした。もう一度お試しください")
    expect(onClose).not.toHaveBeenCalled()
    expect(onDeleted).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByTestId("item-delete-confirm-yes")).not.toBeDisabled())
  })

  it("エラーの中身は画面に出さない", async () => {
    renderWithToast(<ItemForm onClose={vi.fn()} />)
    type("item-name-input", "卵")
    fireEvent.click(screen.getByTestId("item-submit"))

    const alert = await screen.findByRole("alert")
    expect(alert).not.toHaveTextContent("internal detail")
    expect(screen.queryByText(/internal detail/)).toBeNull()
  })

  it("オフラインで保存に失敗するとオフラインの文言を出す", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false)
    renderWithToast(<ItemForm onClose={vi.fn()} />)
    type("item-name-input", "卵")
    fireEvent.click(screen.getByTestId("item-submit"))

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "オフラインのため保存できませんでした。通信できるところでもう一度お試しください"
    )
  })
})

describe("ItemForm: タグの作成の失敗 (#259)", () => {
  it("商品のシートでのタグの作成に失敗すると入力欄が残る", async () => {
    const onClose = vi.fn()
    renderWithToast(<ItemForm onClose={onClose} />)
    // 「追加」はタグの追加と商品の追加の 2 つ。先にあるのがタグの追加
    fireEvent.click(screen.getAllByRole("button", { name: "追加" })[0])
    const input = screen.getByPlaceholderText("新しいタグ名")
    fireEvent.change(input, { target: { value: "日用品" } })
    fireEvent.keyDown(input, { key: "Enter" })

    expect(await screen.findByRole("alert")).toHaveTextContent("タグを追加できませんでした。もう一度お試しください")
    expect(screen.getByPlaceholderText("新しいタグ名")).toHaveValue("日用品")
    expect(onClose).not.toHaveBeenCalled()
  })
})
