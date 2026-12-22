import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"

/**
 * タグの画面の書き込みの失敗（#259。openspec の ui-feedback）。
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

describe("タグの書き込みの失敗（#259）", () => {
  it("タグの作成に失敗すると入力欄が残る", async () => {
    renderPage()
    fireEvent.click(screen.getByTestId("tag-add-button"))
    fireEvent.change(screen.getByTestId("tag-name-input"), { target: { value: "日用品" } })
    fireEvent.click(screen.getByTestId("tag-add-submit"))

    expect(await screen.findByRole("alert")).toHaveTextContent("タグを追加できませんでした。もう一度お試しください")
    expect(screen.getByTestId("tag-name-input")).toHaveValue("日用品")
    expect(screen.getByTestId("tag-add-submit")).not.toBeDisabled()
  })

  it("タグの作成に成功すると入力欄を閉じる", async () => {
    h.createTag.mockResolvedValue({ id: "t2" })
    renderPage()
    fireEvent.click(screen.getByTestId("tag-add-button"))
    fireEvent.change(screen.getByTestId("tag-name-input"), { target: { value: "日用品" } })
    fireEvent.click(screen.getByTestId("tag-add-submit"))

    await waitFor(() => expect(screen.queryByTestId("tag-name-input")).toBeNull())
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("タグの名前の変更に失敗するとシートは開いたまま", async () => {
    renderPage()
    fireEvent.click(screen.getByTestId("tag-edit-t1"))
    const input = await screen.findByTestId("tag-edit-name-input")
    fireEvent.change(input, { target: { value: "食べもの" } })
    fireEvent.click(screen.getByTestId("tag-edit-submit"))

    expect(await screen.findByRole("alert")).toHaveTextContent("保存できませんでした。もう一度お試しください")
    expect(screen.getByTestId("tag-edit-name-input")).toHaveValue("食べもの")
    await waitFor(() => expect(screen.getByTestId("tag-edit-submit")).not.toBeDisabled())
  })

  it("書けないタグの名前は、追加も変更も送らず、欄に理由を出す（#299）", async () => {
    renderPage()
    fireEvent.click(screen.getByTestId("tag-add-button"))
    const added = screen.getByTestId("tag-name-input")
    fireEvent.change(added, { target: { value: "\u200b" } })
    fireEvent.click(screen.getByTestId("tag-add-submit"))
    expect(added).toHaveAccessibleDescription("見えない文字だけのタグ名は使えません")

    fireEvent.click(screen.getByTestId("tag-edit-t1"))
    const edited = await screen.findByTestId("tag-edit-name-input")
    fireEvent.change(edited, { target: { value: "食\u0000品" } })
    fireEvent.click(screen.getByTestId("tag-edit-submit"))
    expect(edited).toHaveAccessibleDescription("タグ名に使えない文字が含まれています")

    expect(h.createTag).not.toHaveBeenCalled()
    expect(h.updateTag).not.toHaveBeenCalled()
  })

  it("タグの削除に失敗すると確認は開いたまま", async () => {
    renderPage()
    fireEvent.click(screen.getByTestId("tag-delete-t1"))
    fireEvent.click(screen.getByTestId("tag-delete-confirm"))

    expect(await screen.findByRole("alert")).toHaveTextContent("削除できませんでした。もう一度お試しください")
    expect(screen.getByTestId("tag-delete-confirm")).toBeInTheDocument()
    expect(screen.getByTestId("tag-item-t1")).toBeInTheDocument()
  })

  it("タグの削除に成功すると確認を閉じる", async () => {
    h.deleteTag.mockResolvedValue(undefined)
    renderPage()
    fireEvent.click(screen.getByTestId("tag-delete-t1"))
    fireEvent.click(screen.getByTestId("tag-delete-confirm"))

    await waitFor(() => expect(screen.queryByTestId("tag-delete-confirm")).toBeNull())
    expect(screen.queryByRole("alert")).toBeNull()
  })
})
