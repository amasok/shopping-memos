import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactElement } from "react"

/** 書けない名前・メモは送らず、欄の近くに理由を出す（#299 の 3.2「見えない文字だけの名前は作れない」） */
const h = vi.hoisted(() => ({ createItem: vi.fn(), updateItem: vi.fn(), createTag: vi.fn() }))

vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: null }) }))
vi.mock("@/hooks/data", () => ({
  useGroups: () => ({ groups: [], isLoading: false }),
  useTags: () => ({ tags: [], isLoading: false }),
  useItemMutations: () => ({ createItem: h.createItem, updateItem: h.updateItem, deleteItem: vi.fn() }),
  useTagMutations: () => ({ createTag: h.createTag }),
}))
vi.mock("../OGPPreview", () => ({ OGPPreview: () => null }))

import { BulkTagSheet } from "../BulkTagSheet"
import { ItemForm } from "../ItemForm"
import { ItemSelector } from "../ItemSelector"
import { ToastProvider } from "@/contexts/ToastContext"
import type { ShoppingItem } from "@/lib/db"

const INVISIBLE = "\u200b"
const at = new Date()
const ITEM: ShoppingItem = { id: "a", name: "りんご", quantity: 1, tagIds: [], createdAt: at, updatedAt: at }
const renderWithToast = (ui: ReactElement) => render(<ToastProvider>{ui}</ToastProvider>)
const change = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } })

/** 欄に理由が結び付いている */
function expectFieldError(input: HTMLElement, text: string | RegExp) {
  expect(input).toHaveAttribute("aria-invalid", "true")
  expect(input).toHaveAccessibleDescription(text)
}

beforeEach(() => {
  vi.resetAllMocks()
  h.createItem.mockResolvedValue(undefined)
  h.createTag.mockResolvedValue({ id: "t9" })
})
afterEach(cleanup)

describe("ItemForm", () => {
  it("ゼロ幅スペースだけの名前は作れず、名前の欄に理由が出る。直すと理由が消えて作れる", async () => {
    renderWithToast(<ItemForm onClose={vi.fn()} />)
    const name = screen.getByTestId("item-name-input")
    change(name, INVISIBLE)
    fireEvent.click(screen.getByTestId("item-submit"))
    expectFieldError(name, "見えない文字だけの商品名は使えません")
    expect(h.createItem).not.toHaveBeenCalled()

    change(name, "牛乳")
    expect(name).not.toHaveAttribute("aria-invalid")
    fireEvent.click(screen.getByTestId("item-submit"))
    await waitFor(() => expect(h.createItem).toHaveBeenCalledTimes(1))
  })

  it("制御文字を含むメモの理由はメモの欄に出る。変更でも同じ", () => {
    renderWithToast(<ItemForm item={ITEM} onClose={vi.fn()} />)
    const memo = screen.getByTestId("item-memo-input")
    change(memo, "a\u0007b")
    fireEvent.click(screen.getByTestId("item-submit"))
    expectFieldError(memo, /使えない文字/)
    expect(screen.getByTestId("item-name-input")).not.toHaveAttribute("aria-invalid")
    expect(h.updateItem).not.toHaveBeenCalled()
  })

  it("追加するタグの名前も確かめる", () => {
    renderWithToast(<ItemForm onClose={vi.fn()} />)
    fireEvent.click(screen.getByText("追加", { selector: "button[type=button]" }))
    const tag = screen.getByPlaceholderText("新しいタグ名")
    change(tag, INVISIBLE)
    fireEvent.keyDown(tag, { key: "Enter" })
    expectFieldError(tag, /タグ名/)
    expect(h.createTag).not.toHaveBeenCalled()
  })
})

describe("ItemSelector", () => {
  const onSubmit = vi.fn()
  const selector = () => (
    <ItemSelector existingItems={[ITEM]} tags={[]} onSubmit={onSubmit} submitLabel="リストを作成" initialSelectedIds={["a"]} />
  )

  it("書けない名前が入ったまま別のタブで作成しても送らず、新規入力のタブに戻って理由を出す", () => {
    renderWithToast(selector())
    fireEvent.click(screen.getByTestId("tab-new"))
    change(screen.getByPlaceholderText("例: 牛乳"), INVISIBLE)
    fireEvent.click(screen.getByTestId("tab-select"))
    fireEvent.click(screen.getByTestId("item-selector-submit"))

    expect(onSubmit).not.toHaveBeenCalled()
    expectFieldError(screen.getByPlaceholderText("例: 牛乳"), /商品名/)
  })
})

describe("BulkTagSheet", () => {
  it("書けないタグの名前は作らず、欄に理由を出す", () => {
    renderWithToast(<BulkTagSheet isOpen onClose={vi.fn()} tags={[]} groupId={undefined} disabled={false} onApply={vi.fn()} />)
    const input = screen.getByTestId("bulk-tag-new-input")
    change(input, INVISIBLE)
    fireEvent.click(screen.getByTestId("bulk-tag-new-add"))
    expectFieldError(input, /タグ名/)
    expect(h.createTag).not.toHaveBeenCalled()
  })
})
