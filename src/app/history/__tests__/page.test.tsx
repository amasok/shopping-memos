import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"

/**
 * 購入履歴の書き込みの失敗（#259。openspec の ui-feedback）。
 * hooks をモックして失敗させ、トーストと、画面・確認が残ることを確かめる
 */
const h = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  search: "",
  selectedGroupId: undefined as string | undefined,
  history: [] as Array<{ id: string; name: string; purchasedAt: Date; listItems: Array<{ id: string; name: string; quantity: number; tagIds: string[]; memo?: string }> }>,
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
vi.mock("@/contexts/GroupContext", () => ({ useGroup: () => ({ selectedGroupId: h.selectedGroupId, setSelectedGroupId: vi.fn() }) }))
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
  h.replace.mockReset()
  h.search = ""
  h.selectedGroupId = undefined
  h.history = [
    {
      id: "h1",
      name: "買い物",
      purchasedAt: new Date(2026, 11, 1),
      listItems: [{ id: "li1", name: "牛乳", quantity: 1, tagIds: [] }],
    },
  ]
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

/** 購入完了を元に戻す（#262。openspec の list-detail「購入完了を元に戻す」） */
describe("購入完了を元に戻す（#262）", () => {
  function renderHistory() {
    return render(
      <ToastProvider>
        <HistoryPage />
      </ToastProvider>
    )
  }

  it("購入完了すると履歴の画面で元に戻すの知らせが出る", async () => {
    h.search = "completed=h1"
    renderHistory()

    expect(await screen.findByRole("status")).toHaveTextContent("購入完了にしました")
    expect(screen.getByTestId("toast-action")).toHaveTextContent("元に戻す")
    // 読み込み直しで出直さないよう、クエリを消す
    expect(h.replace).toHaveBeenCalledWith("/history")
    expect(h.revertHistory).not.toHaveBeenCalled()
  })

  it("元に戻すを押すと履歴を取り消してリストの詳細を開く", async () => {
    h.search = "completed=h1"
    h.revertHistory.mockResolvedValue({ success: true })
    renderHistory()

    fireEvent.click(await screen.findByTestId("toast-action"))

    await waitFor(() => expect(h.push).toHaveBeenCalledWith("/lists/detail?id=h1"))
    expect(h.revertHistory).toHaveBeenCalledTimes(1)
    expect(h.revertHistory).toHaveBeenCalledWith("h1")
  })

  it("完了を元に戻すのに失敗すると履歴の画面に残る", async () => {
    h.search = "completed=h1"
    renderHistory()

    fireEvent.click(await screen.findByTestId("toast-action"))

    expect(await screen.findByRole("alert")).toHaveTextContent("元に戻せませんでした。もう一度お試しください")
    expect(h.push).not.toHaveBeenCalled()
    expect(screen.getByTestId("history-item-h1")).toBeInTheDocument()
    // 履歴の「リストに戻す」からやり直せる
    expect(screen.getByTestId("history-toggle-h1")).toBeInTheDocument()
  })

  it("完了の知らせは再読み込みで出直さない", async () => {
    // 読み込み直したあとの URL には completed が無い
    h.search = ""
    renderHistory()
    await screen.findByTestId("history-item-h1")
    expect(screen.getByRole("status")).toBeEmptyDOMElement()
    expect(h.replace).not.toHaveBeenCalled()
  })

  it("同じ画面が描き直されても知らせは 1 回だけ出す", async () => {
    h.search = "completed=h1"
    const { rerender } = renderHistory()
    await screen.findByTestId("toast-action")
    fireEvent.click(screen.getByTestId("toast-close"))
    rerender(
      <ToastProvider>
        <HistoryPage />
      </ToastProvider>
    )
    expect(screen.queryByTestId("toast")).toBeNull()
    expect(h.replace).toHaveBeenCalledTimes(1)
  })

  it("履歴にないリストを指す完了の知らせは出さない", async () => {
    h.search = "completed=other-list"
    renderHistory()
    await screen.findByTestId("history-item-h1")

    expect(screen.queryByTestId("toast")).toBeNull()
    expect(h.revertHistory).not.toHaveBeenCalled()
    expect(h.push).not.toHaveBeenCalled()
  })

  it("完了したリストが履歴に届いてから知らせを出す", async () => {
    // 古いキャッシュの履歴にはまだ無く、読み直すと入る
    h.search = "completed=h2"
    const { rerender } = renderHistory()
    await screen.findByTestId("history-item-h1")
    expect(screen.queryByTestId("toast")).toBeNull()

    h.history = [
      { id: "h2", name: "今日の買い物", purchasedAt: new Date(2026, 11, 8), listItems: [] },
      ...h.history,
    ]
    rerender(
      <ToastProvider>
        <HistoryPage />
      </ToastProvider>
    )

    expect(await screen.findByRole("status")).toHaveTextContent("購入完了にしました")
  })

  it("ほかのグループのリストの完了の知らせは、グループを切り替えても遅れて出さない", async () => {
    // 個人の履歴を見ている間に、グループ g1 のリスト h2 の完了が渡される（個人の履歴には無い）
    h.search = "completed=h2"
    const { rerender } = renderHistory()
    await screen.findByTestId("history-item-h1")
    expect(h.replace).not.toHaveBeenCalled()

    // g1 に切り替えると h2 が履歴に入るが、知らせは出さずにクエリを消す
    h.selectedGroupId = "g1"
    h.history = [{ id: "h2", name: "グループの買い物", purchasedAt: new Date(2026, 11, 8), listItems: [] }]
    rerender(
      <ToastProvider>
        <HistoryPage />
      </ToastProvider>
    )

    await waitFor(() => expect(h.replace).toHaveBeenCalledWith("/history"))
    expect(screen.queryByTestId("toast")).toBeNull()
  })
})

describe("購入履歴の用語と数量（#264）", () => {
  it("履歴が空のときの説明は購入完了と呼ぶ", () => {
    h.history = []
    render(
      <ToastProvider>
        <HistoryPage />
      </ToastProvider>
    )
    expect(screen.getByTestId("history-empty-state")).toHaveTextContent("買い物リストを購入完了にすると記録されます")
  })

  it("履歴の削除の確認は商品と呼ぶ", async () => {
    renderPage()
    fireEvent.click(screen.getByTestId("history-delete-h1"))
    await screen.findByTestId("history-delete-confirm")
    expect(screen.getByText("履歴に含まれる商品もすべて削除されます。")).toBeInTheDocument()
  })

  it("履歴では数量を×で出す", () => {
    h.history[0].listItems = [{ id: "li1", name: "パン", quantity: 3, tagIds: [] }]
    renderPage()
    expect(screen.getByTestId("history-item-h1")).toHaveTextContent("×3")
    expect(screen.getByTestId("history-item-h1")).not.toHaveTextContent("x3")
  })
})

describe("購入履歴の商品のメモ（#295）", () => {
  it("購入履歴の商品のメモは選べる", () => {
    h.history = [
      {
        id: "h1",
        name: "買い物",
        purchasedAt: new Date(2026, 11, 1),
        listItems: [{ id: "li1", name: "牛乳", quantity: 1, tagIds: [], memo: "特売の日に" }],
      },
    ]
    renderPage()
    expect(screen.getByText("特売の日に").closest(".selectable")).not.toBeNull()
  })
})
