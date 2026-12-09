import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"

/**
 * 下のナビのリストのバッジの数 (#261)。
 * リスト画面 (useListsWithItems) と同じく、選んでいるグループ (または個人) の進行中のリストだけを数える。
 *
 * useLists は本物と同じ選び方 (includeAllGroups が無ければ選んでいるグループだけ) をするモックにする
 */
const state = vi.hoisted(() => ({
  selectedGroupId: "group-a" as string | undefined,
  lists: [] as Array<{ id: string; groupId: string | null; status: string }>,
}))

vi.mock("next/navigation", () => ({ usePathname: () => "/" }))
vi.mock("next/link", () => ({
  default: ({ children, ...props }: { children: React.ReactNode; href: string }) => <a {...props}>{children}</a>,
}))
vi.mock("@/hooks/data", () => ({
  useLists: (options: { status?: string; includeAllGroups?: boolean; groupId?: string }) => {
    const groupId = "groupId" in options ? options.groupId : state.selectedGroupId
    const lists = state.lists.filter(
      (l) =>
        (!options.status || l.status === options.status) &&
        (options.includeAllGroups || (l.groupId ?? undefined) === groupId)
    )
    return { lists, isLoading: false }
  },
}))

import { BottomNav } from "../BottomNav"

beforeEach(() => {
  state.selectedGroupId = "group-a"
  state.lists = []
})
afterEach(cleanup)

describe("BottomNav のリストのバッジ", () => {
  it("選んでいるグループの進行中のリストだけを数える (ほかのグループ・個人のリストは数えない)", () => {
    state.lists = [
      { id: "a1", groupId: "group-a", status: "in_progress" },
      { id: "b1", groupId: "group-b", status: "in_progress" },
      { id: "b2", groupId: "group-b", status: "in_progress" },
      { id: "p1", groupId: null, status: "in_progress" },
    ]
    render(<BottomNav />)
    expect(screen.getByTestId("nav-lists-badge")).toHaveTextContent("1")
  })

  it("選んでいるグループに進行中のリストが無ければ、ほかのグループにあってもバッジを出さない", () => {
    state.lists = [{ id: "b1", groupId: "group-b", status: "in_progress" }]
    render(<BottomNav />)
    expect(screen.queryByTestId("nav-lists-badge")).toBeNull()
  })

  it("個人を選んでいるときは、個人の進行中のリストだけを数える", () => {
    state.selectedGroupId = undefined
    state.lists = [
      { id: "p1", groupId: null, status: "in_progress" },
      { id: "p2", groupId: null, status: "completed" },
      { id: "a1", groupId: "group-a", status: "in_progress" },
    ]
    render(<BottomNav />)
    expect(screen.getByTestId("nav-lists-badge")).toHaveTextContent("1")
  })
})
