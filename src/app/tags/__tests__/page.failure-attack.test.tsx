import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"

/**
 * (attack) タグの画面の書き込みの失敗（#259。openspec の ui-feedback）。
 * hooks をモックして失敗させ、トーストと、入力・確認・シートが残ることを確かめる
 */
const h = vi.hoisted(() => ({
  createTag: vi.fn(),
  updateTag: vi.fn(),
  deleteTag: vi.fn(),
}))

vi.mock("@/components/layouts/AppLayout", () => ({ AppLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock("@/components/layouts/Header", () => ({ Header: () => null }))
vi.mock("@/components/features/groups/GroupSelector", () => ({ GroupSelector: () => null }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: null }) }))
vi.mock("@/contexts/GroupContext", () => ({ useGroup: () => ({ selectedGroupId: undefined, setSelectedGroupId: vi.fn() }) }))
vi.mock("@/hooks/data", () => ({
  useGroups: () => ({ groups: [], isLoading: false }),
  useTags: () => ({ tags: [{ id: "t1", name: "食品" }], isLoading: false }),
  useItems: () => ({ items: [], isLoading: false }),
  useTagMutations: () => ({
    createTag: h.createTag,
    updateTag: h.updateTag,
    deleteTag: h.deleteTag,
    isCreating: false,
    isUpdating: false,
    isDeleting: false,
  }),
}))

import TagsPage from "../page"
import { ToastProvider } from "@/contexts/ToastContext"

function renderPage() {
  return render(
    <ToastProvider>
      <TagsPage />
    </ToastProvider>
  )
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  h.createTag.mockReset().mockRejectedValue(new Error("internal detail"))
  h.updateTag.mockReset().mockRejectedValue(new Error("internal detail"))
  h.deleteTag.mockReset().mockRejectedValue(new Error("internal detail"))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("タグの書き込みの失敗 (attack)", () => {
  it("作成に失敗したあと押し直して成功すると入力欄が閉じる", async () => {
    h.createTag.mockRejectedValueOnce(new Error("x")).mockResolvedValueOnce({ id: "t2" })
    renderPage()
    fireEvent.click(screen.getByTestId("tag-add-button"))
    fireEvent.change(screen.getByTestId("tag-name-input"), { target: { value: "日用品" } })
    fireEvent.click(screen.getByTestId("tag-add-submit"))
    await screen.findByRole("alert")
    fireEvent.click(screen.getByTestId("tag-add-submit"))
    await waitFor(() => expect(screen.queryByTestId("tag-name-input")).toBeNull())
    expect(h.createTag).toHaveBeenCalledTimes(2)
  })

  it("作成・名前の変更・削除のオフラインの文言と、サーバーのメッセージを出さない", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false)
    for (const fn of [h.createTag, h.updateTag, h.deleteTag]) fn.mockRejectedValue(new Error("SECRET-DETAIL"))
    renderPage()
    fireEvent.click(screen.getByTestId("tag-add-button"))
    fireEvent.change(screen.getByTestId("tag-name-input"), { target: { value: "日用品" } })
    fireEvent.click(screen.getByTestId("tag-add-submit"))
    expect(await screen.findByRole("alert")).toHaveTextContent("オフラインのためタグを追加できませんでした。通信できるところでもう一度お試しください")

    fireEvent.click(screen.getByTestId("tag-edit-t1"))
    fireEvent.change(await screen.findByTestId("tag-edit-name-input"), { target: { value: "新" } })
    fireEvent.click(screen.getByTestId("tag-edit-submit"))
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("オフラインのため保存できませんでした"))

    fireEvent.click(screen.getByTestId("tag-delete-t1"))
    fireEvent.click(screen.getByTestId("tag-delete-confirm"))
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("オフラインのため削除できませんでした"))
    expect(document.body.textContent).not.toContain("SECRET-DETAIL")
  })

  it("名前の変更に失敗したあと押し直して成功するとシートが閉じる", async () => {
    h.updateTag.mockRejectedValueOnce(new Error("x")).mockResolvedValueOnce(undefined)
    renderPage()
    fireEvent.click(screen.getByTestId("tag-edit-t1"))
    fireEvent.change(await screen.findByTestId("tag-edit-name-input"), { target: { value: "新" } })
    fireEvent.click(screen.getByTestId("tag-edit-submit"))
    await screen.findByRole("alert")
    await waitFor(() => expect(screen.getByTestId("tag-edit-submit")).not.toBeDisabled())
    fireEvent.click(screen.getByTestId("tag-edit-submit"))
    await waitFor(() => expect(screen.queryByTestId("tag-edit-name-input")).toBeNull())
  })

  it("削除に 2 回続けて失敗しても知らせは 1 つ", async () => {
    renderPage()
    fireEvent.click(screen.getByTestId("tag-delete-t1"))
    fireEvent.click(screen.getByTestId("tag-delete-confirm"))
    await screen.findByRole("alert")
    fireEvent.click(screen.getByTestId("tag-delete-confirm"))
    await waitFor(() => expect(h.deleteTag).toHaveBeenCalledTimes(2))
    expect(screen.getAllByRole("alert")).toHaveLength(1)
  })
})
