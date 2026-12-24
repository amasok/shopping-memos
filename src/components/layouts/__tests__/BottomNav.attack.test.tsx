import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"

/** BottomNav の useLists の呼び方 (#261): 全グループを数える指定を付けず、進行中だけを数える */
const h = vi.hoisted(() => ({ useLists: vi.fn() }))
vi.mock("next/navigation", () => ({ usePathname: () => "/" }))
vi.mock("next/link", () => ({
  default: ({ children, ...props }: { children: React.ReactNode; href: string }) => <a {...props}>{children}</a>,
}))
vi.mock("@/contexts/SyncContext", () => ({ useSync: () => ({ requestCounts: new Map() }) }))
vi.mock("@/hooks/data", () => ({ useLists: (o: unknown) => h.useLists(o) }))

import { BottomNav } from "../BottomNav"

afterEach(() => {
  cleanup()
  h.useLists.mockReset()
})

describe("BottomNav: リストのバッジの問い合わせ", () => {
  it("進行中のリストだけを、全グループを対象にせず (groupId も渡さず選択中のグループで) 数える", () => {
    h.useLists.mockReturnValue({ lists: [] })
    render(<BottomNav />)
    expect(h.useLists).toHaveBeenCalled()
    for (const [opts] of h.useLists.mock.calls) {
      expect(opts).toEqual({ status: "in_progress" })
      expect(opts).not.toHaveProperty("includeAllGroups")
      expect(opts).not.toHaveProperty("groupId")
    }
  })

  it("0 件ならバッジを出さず、件数が増えたらその数を出す", () => {
    h.useLists.mockReturnValue({ lists: [] })
    const { rerender } = render(<BottomNav />)
    expect(screen.queryByTestId("nav-lists-badge")).toBeNull()
    h.useLists.mockReturnValue({ lists: [{ id: "1" }, { id: "2" }, { id: "3" }] })
    rerender(<BottomNav />)
    expect(screen.getByTestId("nav-lists-badge")).toHaveTextContent("3")
  })
})
