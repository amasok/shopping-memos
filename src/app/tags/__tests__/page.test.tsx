import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"

/**
 * タグの管理の画面 (#263)
 * - 同じ名前のタグがあるかは、選んでいるグループ (または個人) のタグだけで判定する
 * - 削除の確認の件数は、紐付く商品をすべて数える (購入済み・進行中のリストに入っているものも)
 *
 * useItems は本物と同じ選び方 (includePurchased・includeInActiveLists が無ければ除く) をするモックにする
 */
type MockItem = { id: string; name: string; tagIds: string[]; purchased: boolean; inActiveList: boolean }
const h = vi.hoisted(() => ({
  selectedGroupId: "group-a" as string | undefined,
  tags: [] as Array<{ id: string; name: string; groupId?: string; createdAt: Date; updatedAt: Date }>,
  items: [] as MockItem[],
  createTag: vi.fn(),
  deleteTag: vi.fn(),
  updateTag: vi.fn(),
}))

vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))
vi.mock("@/components/features/groups/GroupSelector", () => ({ GroupSelector: () => null }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: "u" } }) }))
vi.mock("@/contexts/GroupContext", () => ({
  useGroup: () => ({ selectedGroupId: h.selectedGroupId, setSelectedGroupId: vi.fn() }),
}))
vi.mock("@/hooks/data", () => ({
  useGroups: () => ({ groups: [{ id: "group-a", name: "家族" }], isLoading: false }),
  useTags: () => ({ tags: h.tags, isLoading: false }),
  useItems: (options: { includePurchased?: boolean; includeInActiveLists?: boolean } = {}) => ({
    items: h.items
      .filter((i) => options.includePurchased || !i.purchased)
      .filter((i) => options.includeInActiveLists || !i.inActiveList),
    isLoading: false,
  }),
  useTagMutations: () => ({
    createTag: h.createTag,
    updateTag: h.updateTag,
    deleteTag: h.deleteTag,
    isCreating: false,
    isUpdating: false,
    isDeleting: false,
  }),
}))

import TagsPage from "../page"

const tag = (id: string, name: string, groupId?: string) => ({ id, name, groupId, createdAt: new Date(), updatedAt: new Date() })

beforeEach(() => {
  h.selectedGroupId = "group-a"
  h.tags = []
  h.items = []
  h.createTag.mockReset()
  h.createTag.mockResolvedValue({ id: "new-tag" })
  h.deleteTag.mockReset()
  h.deleteTag.mockResolvedValue(undefined)
  h.updateTag.mockReset()
  h.updateTag.mockResolvedValue(undefined)
})
afterEach(cleanup)

function addTag(name: string) {
  fireEvent.click(screen.getByTestId("tag-add-button"))
  fireEvent.change(screen.getByTestId("tag-name-input"), { target: { value: name } })
  fireEvent.click(screen.getByTestId("tag-add-submit"))
}

describe("タグの管理: 重複の判定", () => {
  it("同じ名前のタグが別のグループのものしか無ければ、選んでいるグループに作る", async () => {
    // グループを切り替えた直後などで、前のグループのタグが一覧に残っている
    h.tags = [tag("t-b", "食品", "group-b")]
    render(<TagsPage />)
    addTag("食品")
    await waitFor(() => expect(h.createTag).toHaveBeenCalledWith({ name: "食品", groupId: "group-a" }))
  })

  it("選んでいるグループに同じ名前のタグがあれば作らない", async () => {
    h.tags = [tag("t-a", "食品", "group-a")]
    render(<TagsPage />)
    addTag("食品")
    await waitFor(() => expect(screen.queryByTestId("tag-name-input")).toBeNull())
    expect(h.createTag).not.toHaveBeenCalled()
  })

  it("個人を選んでいるときは、グループの同じ名前のタグがあっても個人に作る", async () => {
    h.selectedGroupId = undefined
    h.tags = [tag("t-a", "食品", "group-a")]
    render(<TagsPage />)
    addTag("食品")
    await waitFor(() => expect(h.createTag).toHaveBeenCalledWith({ name: "食品", groupId: undefined }))
  })
})

describe("タグの管理: 削除の確認の件数", () => {
  it("購入済みや進行中のリストに入っている商品も含めて、紐付く商品をすべて数える", () => {
    h.tags = [tag("t-a", "食品", "group-a")]
    h.items = [
      { id: "i1", name: "牛乳", tagIds: ["t-a"], purchased: false, inActiveList: false },
      { id: "i2", name: "卵", tagIds: ["t-a"], purchased: true, inActiveList: false },
      { id: "i3", name: "パン", tagIds: ["t-a"], purchased: false, inActiveList: true },
      { id: "i4", name: "洗剤", tagIds: [], purchased: false, inActiveList: false },
    ]
    render(<TagsPage />)
    fireEvent.click(screen.getByTestId("tag-delete-t-a"))
    expect(screen.getByText("3件のアイテムに紐付いています")).toBeInTheDocument()
  })
})

describe("タグの管理: 追加・削除・編集の操作", () => {
  it("Enter で追加し、Escape と × で入力を閉じる", async () => {
    render(<TagsPage />)
    fireEvent.click(screen.getByTestId("tag-add-button"))
    const input = screen.getByTestId("tag-name-input")
    fireEvent.change(input, { target: { value: " 冷凍 " } })
    fireEvent.keyDown(input, { key: "Enter" })
    await waitFor(() => expect(h.createTag).toHaveBeenCalledWith({ name: "冷凍", groupId: "group-a" }))

    fireEvent.click(screen.getByTestId("tag-add-button"))
    fireEvent.keyDown(screen.getByTestId("tag-name-input"), { key: "Escape" })
    expect(screen.queryByTestId("tag-name-input")).toBeNull()

    fireEvent.click(screen.getByTestId("tag-add-button"))
    fireEvent.click(screen.getByLabelText("キャンセル"))
    expect(screen.queryByTestId("tag-name-input")).toBeNull()
  })

  it("空のタグ名では作らない", () => {
    render(<TagsPage />)
    fireEvent.click(screen.getByTestId("tag-add-button"))
    fireEvent.keyDown(screen.getByTestId("tag-name-input"), { key: "Enter" })
    expect(h.createTag).not.toHaveBeenCalled()
  })

  it("削除の確認で「削除」を押すと消し、「キャンセル」なら消さない", async () => {
    h.tags = [tag("t-a", "食品", "group-a")]
    render(<TagsPage />)
    fireEvent.click(screen.getByTestId("tag-delete-t-a"))
    fireEvent.click(screen.getByRole("button", { name: "キャンセル" }))
    expect(screen.queryByTestId("tag-delete-confirm")).toBeNull()

    fireEvent.click(screen.getByTestId("tag-delete-t-a"))
    fireEvent.click(screen.getByTestId("tag-delete-confirm"))
    await waitFor(() => expect(h.deleteTag).toHaveBeenCalledWith("t-a"))
    await waitFor(() => expect(screen.queryByTestId("tag-delete-confirm")).toBeNull())
  })

  it("編集で名前を変えて更新する", async () => {
    h.tags = [tag("t-a", "食品", "group-a")]
    render(<TagsPage />)
    fireEvent.click(screen.getByTestId("tag-edit-t-a"))
    const input = await screen.findByTestId("tag-edit-name-input")
    expect(input).toHaveValue("食品")
    fireEvent.change(input, { target: { value: "  " } })
    expect(screen.getByTestId("tag-edit-submit")).toBeDisabled()
    fireEvent.change(input, { target: { value: " 生鮮 " } })
    fireEvent.click(screen.getByTestId("tag-edit-submit"))
    await waitFor(() => expect(h.updateTag).toHaveBeenCalledWith({ id: "t-a", name: "生鮮" }))
  })

  it("更新に失敗したら、もう一度押せるように戻す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    h.updateTag.mockRejectedValueOnce(new Error("失敗"))
    h.tags = [tag("t-a", "食品", "group-a")]
    render(<TagsPage />)
    fireEvent.click(screen.getByTestId("tag-edit-t-a"))
    fireEvent.click(await screen.findByTestId("tag-edit-submit"))
    await waitFor(() => expect(h.updateTag).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByTestId("tag-edit-submit")).not.toBeDisabled())
  })

  it("タグが無ければ空の表示を出す", () => {
    render(<TagsPage />)
    expect(screen.getByTestId("tags-empty-state")).toBeInTheDocument()
  })
})
