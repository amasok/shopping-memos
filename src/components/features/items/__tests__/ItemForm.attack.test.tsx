import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { flushPromises } from "@/test/settle"

/**
 * ItemForm の共有先の切り替えとタグ (#263) を壊しにいくテスト。
 * useTags は、渡された groupId のタグだけを返す (本物と同じ)
 */
type T = { id: string; name: string; groupId?: string }
const h = vi.hoisted(() => ({
  allTags: [] as { id: string; name: string; groupId?: string }[],
  createItem: vi.fn(),
  createTag: vi.fn(),
}))

vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: "u" } }) }))
vi.mock("@/hooks/data", () => ({
  useGroups: () => ({
    groups: [
      { id: "g1", name: "家族" },
      { id: "g2", name: "職場" },
    ],
    isLoading: false,
  }),
  useTags: (arg: { groupId?: string }) => ({ tags: h.allTags.filter((t) => t.groupId === arg.groupId), isLoading: false }),
  useItemMutations: () => ({
    createItem: h.createItem,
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

const tags: T[] = [
  { id: "p1", name: "個人タグ" },
  { id: "a1", name: "Aタグ", groupId: "g1" },
  { id: "b1", name: "Bタグ", groupId: "g2" },
]

const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } })
const click = (text: string) => fireEvent.click(screen.getByText(text))

beforeEach(() => {
  vi.resetAllMocks()
  h.allTags = tags.map((t) => ({ ...t }))
  h.createItem.mockResolvedValue(undefined)
  h.createTag.mockResolvedValue({ id: "new-tag" })
  vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(cleanup)

describe("ItemForm: 共有先を何度も切り替える (#263)", () => {
  it("個人 → A → B → A と行き来しても、前に選んだタグは戻ってこない", async () => {
    render(<ItemForm onClose={vi.fn()} allowContinue />)
    click("個人タグ")
    click("家族")
    click("Aタグ")
    click("職場")
    click("Bタグ")
    click("家族") // A に戻る。B のタグは外れ、A で前に選んだタグも戻らない
    type("item-name-input", "卵")
    fireEvent.click(screen.getByTestId("item-add-continue"))
    await waitFor(() => expect(h.createItem).toHaveBeenCalled())
    expect(h.createItem).toHaveBeenCalledWith(expect.objectContaining({ groupId: "g1", tagIds: [] }))
  })

  it("グループから個人 (groupId undefined) に戻したときも、グループのタグを外す", async () => {
    render(<ItemForm onClose={vi.fn()} defaultGroupId="g1" allowContinue />)
    click("Aタグ")
    click("個人")
    type("item-name-input", "卵")
    fireEvent.click(screen.getByTestId("item-add-continue"))
    await waitFor(() => expect(h.createItem).toHaveBeenCalled())
    expect(h.createItem).toHaveBeenCalledWith(expect.objectContaining({ groupId: undefined, tagIds: [] }))
  })

  it("「追加して続ける」のあと、同じグループのままならタグは残り、切り替えれば消える", async () => {
    render(<ItemForm onClose={vi.fn()} defaultGroupId="g1" allowContinue />)
    click("Aタグ")
    type("item-name-input", "卵")
    fireEvent.click(screen.getByTestId("item-add-continue"))
    await waitFor(() => expect(h.createItem).toHaveBeenCalledTimes(1))
    expect(h.createItem.mock.calls[0][0]).toMatchObject({ groupId: "g1", tagIds: ["a1"] })

    // 2 件目: タグは残っている (そのまま保存すると同じタグが付く)
    await waitFor(() => expect(screen.getByTestId("item-name-input")).toHaveValue(""))
    type("item-name-input", "牛乳")
    fireEvent.click(screen.getByTestId("item-add-continue"))
    await waitFor(() => expect(h.createItem).toHaveBeenCalledTimes(2))
    expect(h.createItem.mock.calls[1][0]).toMatchObject({ groupId: "g1", tagIds: ["a1"] })

    // 3 件目: 共有先を切り替えたら消える
    await waitFor(() => expect(screen.getByTestId("item-name-input")).toHaveValue(""))
    click("職場")
    type("item-name-input", "パン")
    fireEvent.click(screen.getByTestId("item-add-continue"))
    await waitFor(() => expect(h.createItem).toHaveBeenCalledTimes(3))
    expect(h.createItem.mock.calls[2][0]).toMatchObject({ groupId: "g2", tagIds: [] })
  })

  it("共有先を切り替えると、入力途中のタグ名を捨てて入力欄を閉じる", () => {
    render(<ItemForm onClose={vi.fn()} defaultGroupId="g1" />)
    fireEvent.click(screen.getAllByText("追加", { selector: "button" }).find((b) => b.className.includes("border-dashed"))!)
    fireEvent.change(screen.getByPlaceholderText("新しいタグ名"), { target: { value: "途中" } })
    click("職場")
    expect(screen.queryByPlaceholderText("新しいタグ名")).not.toBeInTheDocument()
  })

  it("切り替えたあとに作るタグは、切り替えたグループに作る", async () => {
    render(<ItemForm onClose={vi.fn()} defaultGroupId="g1" />)
    click("職場")
    fireEvent.click(screen.getAllByText("追加", { selector: "button" }).find((b) => b.className.includes("border-dashed"))!)
    const input = screen.getByPlaceholderText("新しいタグ名")
    fireEvent.change(input, { target: { value: "新" } })
    fireEvent.keyDown(input, { key: "Enter" })
    await waitFor(() => expect(h.createTag).toHaveBeenCalledWith({ name: "新", groupId: "g2" }))
  })

  it("別のグループに同じ名前のタグがあっても、今のグループに新しく作る", async () => {
    h.allTags.push({ id: "a-dup", name: "共通", groupId: "g1" })
    render(<ItemForm onClose={vi.fn()} defaultGroupId="g2" />)
    fireEvent.click(screen.getAllByText("追加", { selector: "button" }).find((b) => b.className.includes("border-dashed"))!)
    const input = screen.getByPlaceholderText("新しいタグ名")
    fireEvent.change(input, { target: { value: "共通" } })
    fireEvent.keyDown(input, { key: "Enter" })
    await waitFor(() => expect(h.createTag).toHaveBeenCalledWith({ name: "共通", groupId: "g2" }))
  })

  it("タグの作成が終わる前に共有先を切り替えても、作ったタグを切り替え先の選択に入れない", async () => {
    let resolve!: (v: { id: string }) => void
    h.createTag.mockReturnValue(new Promise((r) => (resolve = r)))
    render(<ItemForm onClose={vi.fn()} defaultGroupId="g1" />)
    fireEvent.click(screen.getAllByText("追加", { selector: "button" }).find((b) => b.className.includes("border-dashed"))!)
    const input = screen.getByPlaceholderText("新しいタグ名")
    fireEvent.change(input, { target: { value: "遅いタグ" } })
    fireEvent.keyDown(input, { key: "Enter" })
    click("職場")
    expect(h.createTag).toHaveBeenCalled()
    // 作り終えた後の、選択に入れるかを決めるところまで進める
    await act(async () => {
      resolve({ id: "slow-tag-of-g1" })
      await flushPromises()
    })
    type("item-name-input", "卵")
    fireEvent.click(screen.getByTestId("item-submit"))
    await waitFor(() => expect(h.createItem).toHaveBeenCalled())
    expect(h.createItem.mock.calls[0][0].groupId).toBe("g2")
    expect(h.createItem.mock.calls[0][0].tagIds).not.toContain("slow-tag-of-g1")
  })
})

describe("ItemForm: 編集では共有先を変えられない (#263)", () => {
  const item = { id: "i", name: "牛乳", quantity: 1, tagIds: ["a1"], groupId: "g1", createdAt: new Date(), updatedAt: new Date() }

  it("ほかのグループのボタンはすべて無効で、押してもタグが消えない", () => {
    render(<ItemForm item={item} onClose={vi.fn()} />)
    for (const label of ["個人", "職場"]) {
      expect(screen.getByText(label)).toBeDisabled()
      click(label)
    }
    expect(screen.getByText("選択中:")).toBeInTheDocument()
  })

  it("個人の商品の編集では、グループのボタンがすべて無効", () => {
    render(<ItemForm item={{ ...item, groupId: undefined, tagIds: ["p1"] }} onClose={vi.fn()} />)
    expect(screen.getByText("家族")).toBeDisabled()
    expect(screen.getByText("職場")).toBeDisabled()
    expect(screen.getByText("個人")).not.toBeDisabled()
  })

  it("追加の画面では注意書きを出さない", () => {
    render(<ItemForm onClose={vi.fn()} />)
    expect(screen.queryByTestId("item-group-locked-note")).toBeNull()
    expect(screen.getByText("個人")).not.toBeDisabled()
  })
})

describe("ItemForm: 同じ共有先の再選択 (#263)", () => {
  it("今のグループを何度押しても、選んだタグを外さない", async () => {
    render(<ItemForm onClose={vi.fn()} defaultGroupId="g1" />)
    click("Aタグ")
    click("家族")
    click("家族")
    type("item-name-input", "卵")
    fireEvent.click(screen.getByTestId("item-submit"))
    await waitFor(() => expect(h.createItem).toHaveBeenCalled())
    expect(h.createItem).toHaveBeenCalledWith(expect.objectContaining({ groupId: "g1", tagIds: ["a1"] }))
  })

  it("個人のまま「個人」を押しても、選んだ個人のタグを外さない", async () => {
    render(<ItemForm onClose={vi.fn()} />)
    click("個人タグ")
    click("個人")
    type("item-name-input", "卵")
    fireEvent.click(screen.getByTestId("item-submit"))
    await waitFor(() => expect(h.createItem).toHaveBeenCalled())
    expect(h.createItem).toHaveBeenCalledWith(expect.objectContaining({ groupId: undefined, tagIds: ["p1"] }))
  })
})
