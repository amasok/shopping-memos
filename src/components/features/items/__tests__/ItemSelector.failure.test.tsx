import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, fireEvent, waitFor } from "@testing-library/react"

vi.mock("@/hooks/data", () => ({
  useTagMutations: () => ({ createTag: vi.fn() }),
}))

import { ItemSelector } from "../ItemSelector"
import { ToastProvider } from "@/contexts/ToastContext"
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
