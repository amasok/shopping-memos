import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"

/** タグの管理の画面 (#263) を壊しにいく: 個人とグループの境目、空白・大文字小文字、useItems への引数 */
const h = vi.hoisted(() => ({
  selectedGroupId: "group-a" as string | undefined,
  tags: [] as Array<{ id: string; name: string; groupId?: string; createdAt: Date; updatedAt: Date }>,
  items: [] as Array<{ id: string; tagIds: string[] }>,
  createTag: vi.fn(),
  useItems: vi.fn(),
}))

vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))
vi.mock("@/components/features/groups/GroupSelector", () => ({ GroupSelector: () => null }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: "u" } }) }))
vi.mock("@/contexts/GroupContext", () => ({ useGroup: () => ({ selectedGroupId: h.selectedGroupId, setSelectedGroupId: vi.fn() }) }))
vi.mock("@/hooks/data", () => ({
  useGroups: () => ({ groups: [], isLoading: false }),
  useTags: () => ({ tags: h.tags, isLoading: false }),
  useItems: (o: unknown) => {
    h.useItems(o)
    return { items: h.items, isLoading: false }
  },
  useTagMutations: () => ({ createTag: h.createTag, updateTag: vi.fn(), deleteTag: vi.fn(), isCreating: false, isUpdating: false, isDeleting: false }),
}))

import TagsPage from "../page"

const tag = (id: string, name: string, groupId?: string) => ({ id, name, groupId, createdAt: new Date(), updatedAt: new Date() })
function addTag(name: string) {
  fireEvent.click(screen.getByTestId("tag-add-button"))
  fireEvent.change(screen.getByTestId("tag-name-input"), { target: { value: name } })
  fireEvent.click(screen.getByTestId("tag-add-submit"))
}

beforeEach(() => {
  h.selectedGroupId = "group-a"
  h.tags = []
  h.items = []
  h.createTag.mockReset()
  h.createTag.mockResolvedValue({ id: "n" })
  h.useItems.mockReset()
})
afterEach(cleanup)

describe("タグの管理: 重複の判定の境目", () => {
  it("個人を選んでいて、個人に同じ名前のタグ (groupId undefined) があれば作らない", async () => {
    h.selectedGroupId = undefined
    h.tags = [tag("t-p", "食品")]
    render(<TagsPage />)
    addTag("食品")
    await waitFor(() => expect(screen.queryByTestId("tag-name-input")).toBeNull())
    expect(h.createTag).not.toHaveBeenCalled()
  })

  it("前後の空白を除いた名前で判定する", async () => {
    h.tags = [tag("t-a", "食品", "group-a")]
    render(<TagsPage />)
    addTag("  食品  ")
    await waitFor(() => expect(screen.queryByTestId("tag-name-input")).toBeNull())
    expect(h.createTag).not.toHaveBeenCalled()
  })

  it("大文字小文字・全角半角の違う名前は別のタグとして作る (今までと同じ完全一致)", async () => {
    h.tags = [tag("t-a", "Food", "group-a")]
    render(<TagsPage />)
    addTag("food")
    await waitFor(() => expect(h.createTag).toHaveBeenCalledWith({ name: "food", groupId: "group-a" }))
  })

  it("グループを選んでいて、個人の同じ名前のタグしか無ければ、グループに作る", async () => {
    h.tags = [tag("t-p", "食品")]
    render(<TagsPage />)
    addTag("食品")
    await waitFor(() => expect(h.createTag).toHaveBeenCalledWith({ name: "食品", groupId: "group-a" }))
  })

  it("空白だけの名前は何もしない", () => {
    render(<TagsPage />)
    fireEvent.click(screen.getByTestId("tag-add-button"))
    fireEvent.change(screen.getByTestId("tag-name-input"), { target: { value: "   " } })
    expect(screen.getByTestId("tag-add-submit")).toBeDisabled()
    expect(h.createTag).not.toHaveBeenCalled()
  })
})

describe("タグの管理: 商品の数え上げ", () => {
  it("useItems には購入済みも進行中のリストの商品も含める指定で呼ぶ", () => {
    render(<TagsPage />)
    expect(h.useItems).toHaveBeenCalledWith({ includePurchased: true, includeInActiveLists: true })
  })

  it("紐付く商品が無いタグは、削除の確認に件数の警告を出さない", () => {
    h.tags = [tag("t-a", "食品", "group-a")]
    h.items = [{ id: "i", tagIds: ["other"] }]
    render(<TagsPage />)
    fireEvent.click(screen.getByTestId("tag-delete-t-a"))
    expect(screen.queryByText(/件の(商品|アイテム)に紐付いています/)).toBeNull()
  })

  it("別のタグの商品は数えない", () => {
    h.tags = [tag("t-a", "食品", "group-a"), tag("t-b", "日用品", "group-a")]
    h.items = [
      { id: "1", tagIds: ["t-a"] },
      { id: "2", tagIds: ["t-b"] },
      { id: "3", tagIds: ["t-a", "t-b"] },
    ]
    render(<TagsPage />)
    fireEvent.click(screen.getByTestId("tag-delete-t-a"))
    expect(screen.getByText("2件の商品に紐付いています")).toBeInTheDocument()
  })
})
