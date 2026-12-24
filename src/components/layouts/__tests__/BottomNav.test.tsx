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
const requests = vi.hoisted(() => ({ counts: new Map<string, number>() }))
vi.mock("@/contexts/SyncContext", () => ({ useSync: () => ({ requestCounts: requests.counts }) }))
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

describe("グループへの申し込みの印（#300）", () => {
  afterEach(() => void (requests.counts = new Map()))

  it("承認待ちがあれば、設定のタブに全部のグループの合計を出す", () => {
    requests.counts = new Map([["group-a", 1], ["group-b", 2]])
    render(<BottomNav />)
    expect(screen.getByTestId("request-badge")).toHaveTextContent("承認待ち 3 件")
    expect(screen.getByTestId("nav-settings")).toContainElement(screen.getByTestId("request-badge"))
  })

  it("承認待ちがなければ出さない", () => {
    render(<BottomNav />)
    expect(screen.queryByTestId("request-badge")).toBeNull()
  })
})

describe("BottomNav の safe-area と押したときの反応（#295）", () => {
  it("下のナビは下の safe-area の分だけ余白を持つ", () => {
    render(<BottomNav />)
    const nav = screen.getByTestId("bottom-nav")
    expect(nav.className).toMatch(/pb-\[env\(safe-area-inset-bottom\)\]/)
    for (const link of screen.getAllByRole("link")) {
      expect(link).toHaveClass("min-h-[56px]")
    }
  })

  it("下のナビのタブは押すと反応する", () => {
    render(<BottomNav />)
    const links = screen.getAllByRole("link")
    expect(links).toHaveLength(4)
    for (const link of links) {
      expect(link.className).toMatch(/(^|\s)active:/)
      expect(link.className).toMatch(/focus-visible:ring/)
    }
  })
})
