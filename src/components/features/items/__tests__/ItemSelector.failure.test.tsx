import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, fireEvent, waitFor } from "@testing-library/react"

const h = vi.hoisted(() => ({ createTag: vi.fn() }))

vi.mock("@/hooks/data", () => ({
  useTagMutations: () => ({ createTag: h.createTag }),
}))

import { ItemSelector } from "../ItemSelector"
import { ToastProvider } from "@/contexts/ToastContext"
import { PartialSubmitError } from "../partialSubmit"
import type { ShoppingItem } from "@/lib/db"

const items: ShoppingItem[] = [
  { id: "i1", name: "牛乳", quantity: 1, tagIds: [], createdAt: new Date(), updatedAt: new Date() },
  { id: "i2", name: "卵", quantity: 1, tagIds: [], createdAt: new Date(), updatedAt: new Date() },
]

function renderSelector(props: Partial<Parameters<typeof ItemSelector>[0]> = {}) {
  const onSubmit = vi.fn().mockRejectedValue(new Error("internal detail"))
  render(
    <ToastProvider>
      <ItemSelector existingItems={items} tags={[]} onSubmit={onSubmit} {...props} />
    </ToastProvider>
  )
  return { onSubmit }
}

function selectExistingAndAddNew() {
  fireEvent.click(screen.getByLabelText("牛乳"))
  fireEvent.click(screen.getByTestId("tab-new"))
  fireEvent.change(screen.getByPlaceholderText("例: 牛乳"), { target: { value: "パン" } })
  fireEvent.click(screen.getByRole("button", { name: "リストに追加" }))
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {})
})

describe("ItemSelector: 失敗の知らせ (#259)", () => {
  it("リストの作成に失敗すると選んだ商品が残る", async () => {
    renderSelector({
      submitLabel: "リストを作成",
      failurePhrase: "リストを作成できませんでした",
    })
    selectExistingAndAddNew()
    fireEvent.click(screen.getByTestId("item-selector-submit"))

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "リストを作成できませんでした。もう一度お試しください"
    )
    await waitFor(() => expect(screen.getByTestId("item-selector-submit")).not.toBeDisabled())
    expect(screen.getByTestId("item-selector-submit")).toHaveTextContent("2件をリストを作成")
    expect(screen.getByText("パン")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("tab-select"))
    expect(screen.getByLabelText("牛乳")).toBeChecked()
  })

  it("リストへの追加に失敗すると選んだ商品が残る", async () => {
    renderSelector()
    fireEvent.click(screen.getByLabelText("卵"))
    fireEvent.click(screen.getByTestId("item-selector-submit"))

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "リストに追加できませんでした。もう一度お試しください"
    )
    await waitFor(() => expect(screen.getByTestId("item-selector-submit")).not.toBeDisabled())
    expect(screen.getByLabelText("卵")).toBeChecked()
    expect(screen.getByTestId("item-selector-submit")).toHaveTextContent("1件を追加")
  })
})

describe("ItemSelector: タグの作成の失敗 (#259)", () => {
  it("新しい商品の入力でタグの作成に失敗すると入力欄が残る", async () => {
    h.createTag.mockRejectedValue(new Error("internal detail"))
    render(
      <ToastProvider>
        <ItemSelector existingItems={[]} tags={[]} onSubmit={vi.fn()} />
      </ToastProvider>
    )
    fireEvent.click(screen.getByRole("button", { name: "追加" }))
    const input = screen.getByPlaceholderText("新しいタグ名")
    fireEvent.change(input, { target: { value: "日用品" } })
    fireEvent.keyDown(input, { key: "Enter" })

    expect(await screen.findByRole("alert")).toHaveTextContent("タグを追加できませんでした。もう一度お試しください")
    expect(screen.getByPlaceholderText("新しいタグ名")).toHaveValue("日用品")
  })
})

describe("ItemSelector: 途中までの追加の失敗 (#259)", () => {
  it("リストへの追加が途中で失敗すると、追加できた商品は選択から外れ、残りは選んだまま", async () => {
    const { onSubmit } = renderSelector()
    onSubmit.mockRejectedValue(new PartialSubmitError(["i1"], 1, new Error("internal detail")))
    fireEvent.click(screen.getByLabelText("卵"))
    selectExistingAndAddNew()
    fireEvent.change(screen.getByPlaceholderText("例: 牛乳"), { target: { value: "バター" } })
    fireEvent.click(screen.getByRole("button", { name: "リストに追加" }))
    fireEvent.click(screen.getByTestId("item-selector-submit"))

    expect(await screen.findByRole("alert")).toHaveTextContent("リストに追加できませんでした。もう一度お試しください")
    expect(onSubmit).toHaveBeenCalledWith({
      selectedItemIds: ["i2", "i1"],
      newItems: [
        expect.objectContaining({ name: "パン" }),
        expect.objectContaining({ name: "バター" }),
      ],
    })
    await waitFor(() => expect(screen.getByTestId("item-selector-submit")).toHaveTextContent("2件を追加"))
    expect(screen.queryByText("パン")).toBeNull()
    expect(screen.getByText("バター")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("tab-select"))
    expect(screen.getByLabelText("牛乳")).not.toBeChecked()
    expect(screen.getByLabelText("卵")).toBeChecked()
  })
})
