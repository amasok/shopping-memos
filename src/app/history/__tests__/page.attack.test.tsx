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

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: h.push, replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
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

describe("購入履歴の書き込みの失敗 (attack)", () => {
  it("リストに戻すのに失敗したあと押し直して成功すると移る", async () => {
    h.revertHistory.mockRejectedValueOnce(new Error("x")).mockResolvedValueOnce(undefined)
    renderPage()
    fireEvent.click(screen.getByTestId("history-revert-h1"))
    await screen.findByRole("alert")
    fireEvent.click(screen.getByTestId("history-revert-h1"))
    await waitFor(() => expect(h.push).toHaveBeenCalledWith("/lists"))
    expect(h.revertHistory).toHaveBeenCalledTimes(2)
  })

  it("オフラインの文言と、サーバーのメッセージを出さない", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false)
    h.revertHistory.mockRejectedValue(new Error("SECRET-DETAIL"))
    h.deleteHistory.mockRejectedValue(new Error("SECRET-DETAIL"))
    renderPage()
    fireEvent.click(screen.getByTestId("history-revert-h1"))
    expect(await screen.findByRole("alert")).toHaveTextContent("オフラインのためリストに戻せませんでした。通信できるところでもう一度お試しください")
    fireEvent.click(screen.getByTestId("history-delete-h1"))
    fireEvent.click(await screen.findByTestId("history-delete-confirm"))
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("オフラインのため削除できませんでした"))
    expect(document.body.textContent).not.toContain("SECRET-DETAIL")
  })

  it("戻す失敗のすぐあとに削除も失敗すると、知らせは新しい方だけ", async () => {
    renderPage()
    fireEvent.click(screen.getByTestId("history-revert-h1"))
    await screen.findByRole("alert")
    fireEvent.click(screen.getByTestId("history-delete-h1"))
    fireEvent.click(await screen.findByTestId("history-delete-confirm"))
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("削除できませんでした"))
    expect(screen.getAllByRole("alert")).toHaveLength(1)
  })
})
