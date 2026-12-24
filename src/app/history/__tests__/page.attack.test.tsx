import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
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

/** 1 回目は成功し、2 回目からは、もう履歴にないので失敗する（端末の DB のリポジトリと同じ） */
const succeedOnce = () => vi.fn().mockResolvedValueOnce({ success: true }).mockRejectedValue(new Error("履歴が見つかりません"))
const press = (testId: string, times: number) =>
  act(async () => {
    // 描き直す前に続けて押す
    for (let i = 0; i < times; i++) screen.getByTestId(testId).click()
  })

describe("購入履歴の操作の連打（#388）", () => {
  it("「リストに戻す」を連打しても 1 回だけ戻し、成功したのに失敗の知らせを出さない", async () => {
    h.revertHistory.mockReset().mockImplementation(succeedOnce())
    renderPage()
    await press("history-revert-h1", 3)
    // 戻し終わったが、画面がまだ移っていない（履歴の一覧にも残っている）
    await press("history-revert-h1", 1)
    expect(h.revertHistory).toHaveBeenCalledTimes(1)
    expect(h.push.mock.calls).toEqual([["/lists"]])
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("削除の確認の「削除する」を連打しても 1 回だけ消し、成功したのに失敗の知らせを出さない", async () => {
    h.deleteHistory.mockReset().mockImplementation(succeedOnce())
    renderPage()
    fireEvent.click(screen.getByTestId("history-delete-h1"))
    await press("history-delete-confirm", 3)
    // 確認が閉じる動きの間
    await press("history-delete-confirm", 1)
    expect(h.deleteHistory.mock.calls).toEqual([["h1"]])
    expect(screen.queryByRole("alert")).toBeNull()
  })
})
