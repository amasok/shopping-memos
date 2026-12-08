import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"

/**
 * ItemForm のタグのチップの選択状態と、「数量」の見出しの結び付き (#284)
 */
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: null }) }))
vi.mock("@/hooks/data", () => ({
  useGroups: () => ({ groups: [], isLoading: false }),
  useTags: () => ({
    tags: [{ id: "t1", name: "食品", createdAt: new Date(), updatedAt: new Date() }],
    isLoading: false,
  }),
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

afterEach(cleanup)

describe("ItemForm: タグのチップ", () => {
  it("選ぶと aria-pressed が true になり ✓ が付き、外すと戻る", () => {
    render(<ItemForm onClose={vi.fn()} />)
    const group = screen.getByRole("group", { name: "タグ" })
    const chip = within(group).getByRole("button", { name: "食品" })
    expect(chip).toHaveAttribute("aria-pressed", "false")
    expect(chip.querySelector("svg.lucide-check")).toBeNull()

    fireEvent.click(chip)
    expect(chip).toHaveAttribute("aria-pressed", "true")
    expect(chip.querySelector("svg.lucide-check")).toHaveAttribute("aria-hidden", "true")

    fireEvent.click(chip)
    expect(chip).toHaveAttribute("aria-pressed", "false")
    expect(chip.querySelector("svg.lucide-check")).toBeNull()
  })
})

describe("ItemForm: 数量", () => {
  it("± のボタンと表示は「数量」という名前の group に入り、表示は aria-live", () => {
    render(<ItemForm onClose={vi.fn()} />)
    const group = screen.getByRole("group", { name: "数量" })
    within(group).getByRole("button", { name: "数量を減らす" })
    within(group).getByRole("button", { name: "数量を増やす" })
    expect(within(group).getByTestId("quantity-display")).toHaveAttribute("aria-live", "polite")
  })
})
