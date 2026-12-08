import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"

/**
 * 商品のフォームの入力の id と用語（#264）
 */
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: null }) }))
vi.mock("@/hooks/data", () => ({
  useGroups: () => ({ groups: [], isLoading: false }),
  useTags: () => ({ tags: [], isLoading: false }),
  useItemMutations: () => ({
    createItem: vi.fn(),
    updateItem: vi.fn(),
    deleteItem: vi.fn(),
    isCreating: false,
    isUpdating: false,
    isDeleting: false,
  }),
  useTagMutations: () => ({ createTag: vi.fn() }),
}))
vi.mock("../OGPPreview", () => ({ OGPPreview: () => null }))

import { ItemForm } from "../ItemForm"
import { ItemSelector } from "../ItemSelector"

afterEach(() => cleanup())

describe("商品のフォームの入力の id (#264)", () => {
  it("商品のフォームと商品を選ぶ画面を同時に出しても id が重ならない", () => {
    const { container } = render(
      <>
        <div data-testid="form-root">
          <ItemForm onClose={vi.fn()} />
        </div>
        <div data-testid="selector-root">
          <ItemSelector existingItems={[]} tags={[]} onSubmit={vi.fn()} submitLabel="作成" />
        </div>
      </>
    )

    // 画面の中の id はすべて違う
    const ids = Array.from(container.querySelectorAll("[id]")).map((el) => el.id)
    expect(new Set(ids).size).toBe(ids.length)

    // 「商品名」「メモ（任意）」の各ラベルは、同じフォームの中の入力を指す
    for (const rootId of ["form-root", "selector-root"]) {
      const root = screen.getByTestId(rootId)
      for (const text of ["商品名", "メモ（任意）"]) {
        const label = Array.from(root.querySelectorAll("label")).find((l) => l.textContent === text)
        expect(label, `${rootId} の「${text}」`).toBeDefined()
        const forId = label!.getAttribute("for")
        expect(forId).toBeTruthy()
        const target = root.querySelector(`[id="${forId}"]`)
        expect(target, `${rootId} の「${text}」の入力`).not.toBeNull()
        expect(["INPUT", "TEXTAREA"]).toContain(target!.tagName)
      }
    }
  })
})

describe("商品を選ぶ画面の用語 (#264)", () => {
  it("新しく追加する商品の見出しと外すボタン", () => {
    render(<ItemSelector existingItems={[]} tags={[]} onSubmit={vi.fn()} submitLabel="作成" />)
    fireEvent.change(screen.getByLabelText("商品名"), { target: { value: "牛乳" } })
    fireEvent.click(screen.getByRole("button", { name: "リストに追加" }))

    expect(screen.getByText("新しく追加する商品 (1件)")).toBeInTheDocument()
    expect(screen.queryByText(/アイテム/)).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "「牛乳」を外す" }))
    expect(screen.queryByText(/新しく追加する商品/)).toBeNull()
  })

  it("新しく追加する商品の数量は×で出す", () => {
    render(<ItemSelector existingItems={[]} tags={[]} onSubmit={vi.fn()} submitLabel="作成" />)
    fireEvent.change(screen.getByLabelText("商品名"), { target: { value: "卵" } })
    fireEvent.click(screen.getByLabelText("数量を増やす"))
    fireEvent.click(screen.getByRole("button", { name: "リストに追加" }))
    expect(screen.getByText("卵 ×2")).toBeInTheDocument()
  })

  it("既存の商品の数量は×で出す", () => {
    const at = new Date()
    render(
      <ItemSelector
        existingItems={[{ id: "i1", name: "パン", quantity: 3, tagIds: [], createdAt: at, updatedAt: at }]}
        tags={[]}
        onSubmit={vi.fn()}
        submitLabel="作成"
      />
    )
    expect(screen.getByRole("checkbox", { name: "パン ×3" })).toBeInTheDocument()
    expect(screen.queryByText(/x3/)).toBeNull()
  })
})

describe("商品のフォームの用語 (#264)", () => {
  it("名前の入力のラベルは商品名", () => {
    render(<ItemForm onClose={vi.fn()} />)
    expect(screen.getByLabelText("商品名")).toBe(screen.getByTestId("item-name-input"))
  })
})
