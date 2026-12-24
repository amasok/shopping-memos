import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { ReactNode } from "react"

/**
 * タグの追加を続けて押したとき（#388）。
 * 作り終わる前に Enter やボタンをもう一度押しても、同じ名前のタグを 2 つ作らない。
 * タグを追加できる 4 つの画面で同じことを確かめる
 */
const h = vi.hoisted(() => ({ createTag: vi.fn() }))

vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))
vi.mock("@/components/features/groups/GroupSelector", () => ({ GroupSelector: () => null }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: null }) }))
vi.mock("@/contexts/GroupContext", () => ({
  useGroup: () => ({ selectedGroupId: undefined, setSelectedGroupId: vi.fn() }),
}))
vi.mock("@/hooks/data", () => ({
  useGroups: () => ({ groups: [], isLoading: false }),
  useTags: () => ({ tags: [], isLoading: false }),
  useItems: () => ({ items: [], isLoading: false }),
  useItemMutations: () => ({ createItem: vi.fn(), updateItem: vi.fn(), deleteItem: vi.fn() }),
  useTagMutations: () => ({ createTag: h.createTag, updateTag: vi.fn(), deleteTag: vi.fn() }),
}))

import TagsPage from "@/app/tags/page"
import { BulkTagSheet } from "../BulkTagSheet"
import { ItemForm } from "../ItemForm"
import { ItemSelector } from "../ItemSelector"

let resolvers: Array<(tag: { id: string }) => void>

beforeEach(() => {
  resolvers = []
  h.createTag.mockReset().mockImplementation(() => new Promise((resolve) => resolvers.push(resolve)))
})
afterEach(cleanup)

const screens = [
  {
    name: "商品のシート",
    open: () => {
      render(<ItemForm onClose={vi.fn()} />)
      // 商品のシートの送信ボタンも「追加」なので、先にあるタグの方を取る
      fireEvent.click(screen.getAllByRole("button", { name: "追加" })[0])
    },
    button: () => screen.getByPlaceholderText("新しいタグ名").nextElementSibling as HTMLElement,
  },
  {
    name: "リストに入れる商品の新規入力",
    open: () => {
      render(<ItemSelector existingItems={[]} tags={[]} onSubmit={vi.fn()} />)
      fireEvent.click(screen.getByRole("button", { name: "追加" }))
    },
    button: () => screen.getByRole("button", { name: "追加" }),
  },
  {
    name: "タグの管理",
    open: () => {
      render(<TagsPage />)
      fireEvent.click(screen.getByTestId("tag-add-button"))
    },
    button: () => screen.getByTestId("tag-add-submit"),
  },
]

describe.each(screens)("$name: タグの追加の連打", ({ open, button }) => {
  const input = () => screen.getByPlaceholderText("新しいタグ名")

  it("Enter を続けて押しても 1 つだけ作る", async () => {
    open()
    fireEvent.change(input(), { target: { value: "お菓子" } })
    fireEvent.keyDown(input(), { key: "Enter" })
    fireEvent.keyDown(input(), { key: "Enter" })
    expect(h.createTag).toHaveBeenCalledTimes(1)

    await act(async () => resolvers.forEach((resolve) => resolve({ id: "t-new" })))
    expect(screen.queryByPlaceholderText("新しいタグ名")).toBeNull()
  })

  it("ボタンを続けて押しても 1 つだけ作る", () => {
    open()
    fireEvent.change(input(), { target: { value: "お菓子" } })
    fireEvent.click(button())
    fireEvent.click(button())
    expect(h.createTag).toHaveBeenCalledTimes(1)
  })

  it("作るのに失敗したら、同じ入力のまま押し直せる", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    h.createTag.mockRejectedValueOnce(new Error("boom"))
    open()
    fireEvent.change(input(), { target: { value: "お菓子" } })
    await act(async () => {
      fireEvent.keyDown(input(), { key: "Enter" })
    })
    expect(input()).toHaveValue("お菓子")
    fireEvent.keyDown(input(), { key: "Enter" })
    expect(h.createTag).toHaveBeenCalledTimes(2)
  })
})

describe("タグの一括付け: タグの追加の連打", () => {
  it("続けて送っても 1 つだけ作る", () => {
    render(<BulkTagSheet isOpen onClose={vi.fn()} tags={[]} groupId={undefined} disabled={false} onApply={vi.fn()} />)
    const input = screen.getByTestId("bulk-tag-new-input")
    fireEvent.change(input, { target: { value: "お菓子" } })
    fireEvent.submit(input.closest("form")!)
    fireEvent.submit(input.closest("form")!)
    expect(h.createTag).toHaveBeenCalledTimes(1)
  })
})
