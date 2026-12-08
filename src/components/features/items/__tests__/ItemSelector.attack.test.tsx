import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { Tag } from "@/lib/db"

/** ItemSelector の新しいタグの追加 (#263): 個人 (groupId undefined) とグループの境目 */
const h = vi.hoisted(() => ({ createTag: vi.fn() }))
vi.mock("@/hooks/data", () => ({ useTagMutations: () => ({ createTag: h.createTag }) }))

import { ItemSelector } from "../ItemSelector"

const tag = (id: string, name: string, groupId?: string): Tag => ({ id, name, groupId, createdAt: new Date(), updatedAt: new Date() })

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

describe("ItemSelector: 重複の判定の境目", () => {
  it("グループを選んでいて、個人の同じ名前のタグしか無ければ、グループに新しく作る", async () => {
    render(<ItemSelector existingItems={[]} tags={[tag("p", "食品")]} groupId="group-a" onSubmit={vi.fn()} />)
    addTag("食品")
    await waitFor(() => expect(h.createTag).toHaveBeenCalledWith({ name: "食品", groupId: "group-a" }))
  })

  it("個人で、個人の同じ名前のタグがあれば作らずにそれを選ぶ", async () => {
    render(<ItemSelector existingItems={[]} tags={[tag("p", "食品")]} onSubmit={vi.fn()} />)
    addTag("食品")
    await waitFor(() => expect(screen.getByRole("button", { name: "食品" })).toHaveClass("bg-blue-600"))
    expect(h.createTag).not.toHaveBeenCalled()
  })
})
