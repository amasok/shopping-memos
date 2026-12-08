import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"

/**
 * 購入履歴の書き込みの失敗（#259。openspec の ui-feedback）。
 * hooks をモックして失敗させ、トーストと、画面・確認が残ることを確かめる
 */
const h = vi.hoisted(() => ({
  push: vi.fn(),
  revertHistory: vi.fn(),
  deleteHistory: vi.fn(),
}))

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: h.push }) }))
vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))
vi.mock("@/components/features/groups/GroupSelector", () => ({ GroupSelector: () => null }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: null }) }))
vi.mock("@/contexts/GroupContext", () => ({ useGroup: () => ({ selectedGroupId: undefined, setSelectedGroupId: vi.fn() }) }))
vi.mock("@/hooks/data", () => ({
  useGroups: () => ({ groups: [], isLoading: false }),
  useTags: () => ({ tags: [], isLoading: false }),
  useHistory: () => ({
    history: [
      {
        id: "h1",
        name: "買い物",
        purchasedAt: new Date(2026, 11, 1),
        listItems: [{ id: "li1", name: "牛乳", quantity: 1, tagIds: [] }],
      },
    ],
    isLoading: false,
  }),
  useHistoryMutations: () => ({
    revertHistory: h.revertHistory,
    deleteHistory: h.deleteHistory,
    isReverting: false,
    isDeleting: false,
  }),
}))

import HistoryPage from "../page"
import { ToastProvider } from "@/contexts/ToastContext"

function renderPage() {
  render(
    <ToastProvider>
      <HistoryPage />
    </ToastProvider>
  )
  fireEvent.click(screen.getByTestId("history-toggle-h1"))
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  h.push.mockReset()
  h.revertHistory.mockReset().mockRejectedValue(new Error("internal detail"))
  h.deleteHistory.mockReset().mockRejectedValue(new Error("internal detail"))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("購入履歴の書き込みの失敗（#259）", () => {
  it("履歴をリストに戻すのに失敗すると履歴の画面に残る", async () => {
    renderPage()
    fireEvent.click(screen.getByTestId("history-revert-h1"))

    expect(await screen.findByRole("alert")).toHaveTextContent("リストに戻せませんでした。もう一度お試しください")
    expect(h.push).not.toHaveBeenCalled()
    expect(screen.getByTestId("history-item-h1")).toBeInTheDocument()
  })

  it("履歴をリストに戻すのに成功するとリストの画面に移る", async () => {
    h.revertHistory.mockResolvedValue(undefined)
    renderPage()
    fireEvent.click(screen.getByTestId("history-revert-h1"))

    await waitFor(() => expect(h.push).toHaveBeenCalledWith("/lists"))
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("履歴の削除に失敗すると確認は開いたまま", async () => {
    renderPage()
    fireEvent.click(screen.getByTestId("history-delete-h1"))
    fireEvent.click(await screen.findByTestId("history-delete-confirm"))

    expect(await screen.findByRole("alert")).toHaveTextContent("削除できませんでした。もう一度お試しください")
    expect(screen.getByTestId("history-delete-confirm")).toBeInTheDocument()
  })
})
