import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { flushPromises } from "@/test/settle"

/**
 * 購入履歴の書き込みの失敗（#259。openspec の ui-feedback）。
 * hooks をモックして失敗させ、トーストと、画面・確認が残ることを確かめる
 */
const h = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  search: "",
  history: [] as Array<{ id: string; name: string; purchasedAt: Date; listItems: Array<{ id: string; name: string; quantity: number; tagIds: string[] }> }>,
  revertHistory: vi.fn(),
  deleteHistory: vi.fn(),
}))

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: h.push, replace: h.replace }),
  useSearchParams: () => new URLSearchParams(h.search),
}))
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))
vi.mock("@/components/features/groups/GroupSelector", () => ({ GroupSelector: () => null }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: null }) }))
vi.mock("@/contexts/GroupContext", () => ({ useGroup: () => ({ selectedGroupId: undefined, setSelectedGroupId: vi.fn() }) }))
vi.mock("@/hooks/data", () => ({
  useGroups: () => ({ groups: [], isLoading: false }),
  useTags: () => ({ tags: [], isLoading: false }),
  useHistory: () => ({ history: h.history, isLoading: false }),
  useHistoryMutations: () => ({
    revertHistory: h.revertHistory,
    deleteHistory: h.deleteHistory,
    isReverting: false,
    isDeleting: false,
  }),
}))

import HistoryPage from "../page"
import { ToastProvider } from "@/contexts/ToastContext"

function renderHistory() {
  return render(
    <ToastProvider>
      <HistoryPage />
    </ToastProvider>
  )
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  h.push.mockReset()
  h.replace.mockReset()
  h.search = ""
  h.history = [
    { id: "h1", name: "買い物", purchasedAt: new Date(2026, 11, 1), listItems: [] },
  ]
  h.revertHistory.mockReset().mockResolvedValue({ success: true })
  h.deleteHistory.mockReset().mockResolvedValue({ success: true })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("完了の取り消しの不正な ID（攻撃）", () => {
  it.each([
    ["空", "completed="],
    ["存在しない ID", "completed=nope"],
    ["プロトタイプ汚染風", "completed=__proto__"],
    ["大文字小文字違い", "completed=H1"],
    ["前後に空白", "completed=%20h1"],
    ["末尾に余計な文字", "completed=h1%00"],
    ["タグ", "completed=%3Cscript%3Ealert(1)%3C%2Fscript%3E"],
    ["とても長い ID", `completed=${"a".repeat(5000)}`],
  ])("%s の completed では知らせを出さず、何も書かず、移動しない", async (_name, search) => {
    h.search = search
    renderHistory()
    await screen.findByTestId("history-item-h1")
    expect(screen.queryByTestId("toast")).toBeNull()
    expect(h.revertHistory).not.toHaveBeenCalled()
    expect(h.push).not.toHaveBeenCalled()
    expect(h.replace).not.toHaveBeenCalled()
  })

  it("completed が複数あるときは最初の値だけを見る", async () => {
    h.search = "completed=nope&completed=h1"
    renderHistory()
    await screen.findByTestId("history-item-h1")
    expect(screen.queryByTestId("toast")).toBeNull()
    expect(h.revertHistory).not.toHaveBeenCalled()
  })

  it("元に戻すを続けて押しても取り消しは 1 回だけ", async () => {
    h.search = "completed=h1"
    h.revertHistory.mockImplementation(() => new Promise(() => {}))
    renderHistory()
    const button = await screen.findByTestId("toast-action")
    fireEvent.click(button)
    fireEvent.click(button)
    await act(flushPromises)
    expect(h.revertHistory).toHaveBeenCalledTimes(1)
  })

  it("履歴が空の間は知らせを出さず、後から入ると 1 回だけ出す", async () => {
    h.search = "completed=h1"
    h.history = []
    const { rerender } = renderHistory()
    expect(screen.queryByTestId("toast")).toBeNull()
    h.history = [{ id: "h1", name: "買い物", purchasedAt: new Date(2026, 11, 1), listItems: [] }]
    rerender(
      <ToastProvider>
        <HistoryPage />
      </ToastProvider>
    )
    expect(await screen.findByRole("status")).toHaveTextContent("購入完了にしました")
    expect(h.replace).toHaveBeenCalledTimes(1)
  })

  it("ID に特殊文字があっても、詳細への移動先をエンコードする", async () => {
    h.search = "completed=a%26b%3Dc"
    h.history = [{ id: "a&b=c", name: "買い物", purchasedAt: new Date(2026, 11, 1), listItems: [] }]
    renderHistory()
    fireEvent.click(await screen.findByTestId("toast-action"))
    await waitFor(() => expect(h.push).toHaveBeenCalledWith("/lists/detail?id=a%26b%3Dc"))
  })
})
