import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import type { ReactNode } from "react"

/**
 * 買い物リストの一覧の件数の文言（#264。openspec の ui-conventions「買い物の進み具合を文字と役割で伝える」）
 */
const h = vi.hoisted(() => ({
  lists: [] as Array<{ id: string; name: string }>,
  listItems: [] as Array<{ id: string; listId: string; checked: boolean }>,
}))

vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))
vi.mock("@/components/features/groups/GroupSelector", () => ({ GroupSelector: () => null }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: null }) }))
vi.mock("@/contexts/GroupContext", () => ({ useGroup: () => ({ selectedGroupId: undefined, setSelectedGroupId: vi.fn() }) }))
vi.mock("@/hooks/data", () => ({
  useGroups: () => ({ groups: [], isLoading: false }),
  useListsWithItems: () => ({ lists: h.lists, listItems: h.listItems, isLoading: false }),
}))

import ListsPage from "../page"

afterEach(() => cleanup())

describe("買い物リストの一覧の件数（#264）", () => {
  it("買い物リストの一覧ではカゴに入れた件数を文字で出す", () => {
    h.lists = [{ id: "l1", name: "週末" }]
    h.listItems = [
      { id: "a", listId: "l1", checked: true },
      { id: "b", listId: "l1", checked: false },
      { id: "c", listId: "l1", checked: false },
    ]
    render(<ListsPage />)
    const row = screen.getByTestId("list-item-l1")
    expect(row).toHaveTextContent("カゴに入れた 1/3")
    expect(row).not.toHaveTextContent("完了")
  })
})

// Scenario: リストの一覧からまとめて追加を開く（#493）
describe("まとめて追加の入口", () => {
  it.each([["ある", [{ id: "l1", name: "週末" }]], ["ない", []]])("進行中のリストが%sときに、まとめて追加の画面へのボタンが出る", (_, lists) => {
    h.lists = lists
    h.listItems = []
    render(<ListsPage />)
    expect(screen.getByTestId("lists-paste-button")).toHaveTextContent("まとめて追加")
    expect(screen.getByTestId("lists-paste-button").closest("a")).toHaveAttribute("href", "/lists/paste")
  })
})
