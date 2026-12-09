import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { Tag, ShoppingItem } from "@/lib/db"

/** ItemForm / ItemSelector のタグのチップと見出しの境界 (#284) */
const h = vi.hoisted(() => ({ createTag: vi.fn(), tags: [] as unknown[] }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: null }) }))
vi.mock("@/hooks/data", () => ({
  useGroups: () => ({ groups: [], isLoading: false }),
  useTags: () => ({ tags: h.tags, isLoading: false }),
  useItemMutations: () => ({
    createItem: vi.fn(),
    updateItem: vi.fn(),
    deleteItem: vi.fn(),
    isCreating: false,
    isUpdating: false,
    isDeleting: false,
  }),
  useTagMutations: () => ({ createTag: h.createTag }),
}))
vi.mock("../OGPPreview", () => ({ OGPPreview: () => null }))

import { ItemForm } from "../ItemForm"
import { ItemSelector } from "../ItemSelector"

const at = new Date()
const tag = (id: string, name: string): Tag => ({ id, name, createdAt: at, updatedAt: at })
const hasMark = (el: HTMLElement) => el.querySelector("svg.lucide-check") !== null

beforeEach(() => {
  h.tags = [tag("t1", "食品"), tag("t2", "日用品")]
  h.createTag.mockReset()
  h.createTag.mockResolvedValue({ id: "new" })
})
afterEach(cleanup)

function addTag(name: string) {
  fireEvent.click(within(screen.getByRole("group", { name: "タグ" })).getByRole("button", { name: "追加" }))
  const input = screen.getByPlaceholderText("新しいタグ名")
  fireEvent.change(input, { target: { value: name } })
  fireEvent.keyDown(input, { key: "Enter" })
}

describe("同じ画面に ItemForm と ItemSelector を出す", () => {
  it("aria-labelledby の指す id が重ならず、それぞれの group が名前を持つ", () => {
    const { container } = render(
      <>
        <div data-testid="f"><ItemForm onClose={vi.fn()} /></div>
        <div data-testid="s"><ItemSelector existingItems={[]} tags={h.tags as Tag[]} onSubmit={vi.fn()} /></div>
      </>
    )
    const ids = Array.from(container.querySelectorAll("[id]")).map((e) => e.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const root of ["f", "s"]) {
      const scope = within(screen.getByTestId(root))
      expect(scope.getByRole("group", { name: "数量" })).toBeInTheDocument()
      expect(scope.getByRole("group", { name: "タグ" })).toBeInTheDocument()
    }
    // 参照先がすべて実在する
    container.querySelectorAll("[aria-labelledby]").forEach((e) => {
      expect(document.getElementById(e.getAttribute("aria-labelledby")!)).not.toBeNull()
    })
  })
})

describe("ItemForm: タグ", () => {
  it("新しいタグを追加して自動で選ばれたら、aria-pressed と ✓ が付く", async () => {
    const { rerender } = render(<ItemForm onClose={vi.fn()} />)
    addTag("肉")
    await waitFor(() => expect(h.createTag).toHaveBeenCalled())
    h.tags = [...h.tags, tag("new", "肉")]
    rerender(<ItemForm onClose={vi.fn()} />)
    const chip = within(screen.getByRole("group", { name: "タグ" })).getByRole("button", { name: "肉" })
    expect(chip).toHaveAttribute("aria-pressed", "true")
    expect(hasMark(chip)).toBe(true)
  })

  it("編集で既存のタグが選ばれた状態で開くと、そのタグだけ押された状態", () => {
    const item: ShoppingItem = { id: "i", name: "牛乳", quantity: 1, tagIds: ["t2"], createdAt: at, updatedAt: at }
    render(<ItemForm item={item} onClose={vi.fn()} />)
    const group = screen.getByRole("group", { name: "タグ" })
    expect(within(group).getByRole("button", { name: "日用品" })).toHaveAttribute("aria-pressed", "true")
    expect(hasMark(within(group).getByRole("button", { name: "日用品" }))).toBe(true)
    expect(within(group).getByRole("button", { name: "食品" })).toHaveAttribute("aria-pressed", "false")
  })

  it("編集で、持っていないタグ id が混ざっていても壊れない", () => {
    const item: ShoppingItem = { id: "i", name: "牛乳", quantity: 1, tagIds: ["ghost"], createdAt: at, updatedAt: at }
    render(<ItemForm item={item} onClose={vi.fn()} />)
    const group = screen.getByRole("group", { name: "タグ" })
    expect(group.querySelectorAll('[aria-pressed="true"]').length).toBe(0)
  })

  it("数量の表示は、上限・下限でも group の中で aria-live のまま", () => {
    render(<ItemForm onClose={vi.fn()} />)
    const group = screen.getByRole("group", { name: "数量" })
    fireEvent.click(within(group).getByRole("button", { name: "数量を減らす" }))
    expect(within(group).getByTestId("quantity-display")).toHaveTextContent("1")
    expect(within(group).getByTestId("quantity-display")).toHaveAttribute("aria-live", "polite")
  })
})

describe("ItemSelector: タグ", () => {
  it("新しいタグを追加して自動で選ばれたら、aria-pressed と ✓ が付く", async () => {
    const { rerender } = render(<ItemSelector existingItems={[]} tags={h.tags as Tag[]} onSubmit={vi.fn()} />)
    addTag("肉")
    await waitFor(() => expect(h.createTag).toHaveBeenCalled())
    rerender(<ItemSelector existingItems={[]} tags={[...(h.tags as Tag[]), tag("new", "肉")]} onSubmit={vi.fn()} />)
    const chip = within(screen.getByRole("group", { name: "タグ" })).getByRole("button", { name: "肉" })
    expect(chip).toHaveAttribute("aria-pressed", "true")
    expect(hasMark(chip)).toBe(true)
  })

  it("タグが 0 件でも「タグ」の group は壊れた参照にならない", () => {
    const { container } = render(<ItemSelector existingItems={[]} tags={[]} onSubmit={vi.fn()} />)
    container.querySelectorAll("[aria-labelledby]").forEach((e) => {
      expect(document.getElementById(e.getAttribute("aria-labelledby")!)).not.toBeNull()
    })
  })
})
