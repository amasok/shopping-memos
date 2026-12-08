import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { Tag } from "@/lib/db"

/**
 * ItemSelector の新しいタグの追加 (#263)。
 * 同じ名前のタグがあるかは、同じグループ (または個人) のタグだけで判定する。
 * 別のグループのタグを、このグループの商品に付けない
 */
const h = vi.hoisted(() => ({ createTag: vi.fn() }))
vi.mock("@/hooks/data", () => ({ useTagMutations: () => ({ createTag: h.createTag }) }))

import { ItemSelector } from "../ItemSelector"

const tag = (id: string, name: string, groupId?: string): Tag => ({
  id,
  name,
  groupId,
  createdAt: new Date(),
  updatedAt: new Date(),
})

function addTag(name: string) {
  fireEvent.click(screen.getByRole("button", { name: "追加" }))
  const input = screen.getByPlaceholderText("新しいタグ名")
  fireEvent.change(input, { target: { value: name } })
  fireEvent.keyDown(input, { key: "Enter" })
}

beforeEach(() => {
  h.createTag.mockReset()
  h.createTag.mockResolvedValue({ id: "new-tag" })
})
afterEach(cleanup)

describe("ItemSelector: 新しいタグの追加", () => {
  it("同じ名前のタグが別のグループにしかなければ、このグループに新しく作る", async () => {
    render(
      <ItemSelector existingItems={[]} tags={[tag("other", "食品", "group-b")]} groupId="group-a" onSubmit={vi.fn()} />
    )
    addTag("食品")
    await waitFor(() => expect(h.createTag).toHaveBeenCalledWith({ name: "食品", groupId: "group-a" }))
    // 別のグループのタグは選ばない
    expect(screen.getByRole("button", { name: "食品" })).not.toHaveClass("bg-blue-600")
  })

  it("個人のときは、グループのタグを同じ名前でも使わずに個人のタグを作る", async () => {
    render(<ItemSelector existingItems={[]} tags={[tag("other", "食品", "group-b")]} onSubmit={vi.fn()} />)
    addTag("食品")
    await waitFor(() => expect(h.createTag).toHaveBeenCalledWith({ name: "食品", groupId: undefined }))
  })

  it("同じグループに同じ名前のタグがあれば、作らずにそのタグを選ぶ", async () => {
    render(
      <ItemSelector existingItems={[]} tags={[tag("same", "食品", "group-a")]} groupId="group-a" onSubmit={vi.fn()} />
    )
    addTag("食品")
    await waitFor(() => expect(screen.getByRole("button", { name: "食品" })).toHaveClass("bg-blue-600"))
    expect(h.createTag).not.toHaveBeenCalled()
  })
})

describe("ItemSelector: タグの作成中のグループの変更", () => {
  it("タグの作成が終わる前にグループが変わったら、作ったタグを選ばない (#263)", async () => {
    let resolve!: (t: { id: string }) => void
    h.createTag.mockReturnValue(new Promise((r) => (resolve = r)))
    const { rerender } = render(
      <ItemSelector existingItems={[]} tags={[]} groupId="group-a" onSubmit={vi.fn()} />
    )
    addTag("食品")
    await waitFor(() => expect(h.createTag).toHaveBeenCalledWith({ name: "食品", groupId: "group-a" }))
    // 切り替え先のグループに、同じ id のタグが見えている (選ばれていないことを確かめるため)
    rerender(
      <ItemSelector existingItems={[]} tags={[tag("new-tag", "食品", "group-b")]} groupId="group-b" onSubmit={vi.fn()} />
    )
    resolve({ id: "new-tag" })
    await waitFor(() => expect(screen.queryByPlaceholderText("新しいタグ名")).toBeNull())
    expect(screen.getByRole("button", { name: "食品" })).not.toHaveClass("bg-blue-600")
  })
})
