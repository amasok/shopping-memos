import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"

/** 選ぶモードの部品（#256。catalog「商品を選ぶモード」「選んだ商品へのタグの一括付け」） */
const h = vi.hoisted(() => ({ createTag: vi.fn(), showError: vi.fn() }))

vi.mock("@/hooks/data", () => ({ useTagMutations: () => ({ createTag: h.createTag }) }))
vi.mock("@/contexts/ToastContext", () => ({ useToast: () => ({ showError: h.showError, showToast: vi.fn() }) }))

import { SelectionActionBar } from "../SelectionActionBar"
import { BulkTagSheet } from "../BulkTagSheet"
import { useItemSelection } from "../useItemSelection"

beforeEach(() => {
  h.createTag.mockReset().mockResolvedValue({ id: "t-new" })
  h.showError.mockReset()
  vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const noop = () => {}
const barProps = {
  count: 2,
  canAddToList: true,
  disabled: false,
  onDelete: noop,
  onCreateList: noop,
  onAddToList: noop,
  onTag: noop,
  onCancel: noop,
}

describe("SelectionActionBar", () => {
  it("件数と操作と「選ぶのをやめる」を出す", () => {
    const onTag = vi.fn()
    render(<SelectionActionBar {...barProps} onTag={onTag} />)
    expect(screen.getByTestId("selection-count").textContent).toBe("2 件を選択中")
    for (const label of ["削除", "リストを作る", "タグをつける"]) {
      expect(screen.getByRole("button", { name: label })).toBeTruthy()
    }
    expect(screen.getByRole("button", { name: "選ぶのをやめる" })).toBeTruthy()
    fireEvent.click(screen.getByTestId("bulk-tag"))
    expect(onTag).toHaveBeenCalled()
  })

  it("グループを移動の操作は出さない（#62 O11 で消した）", () => {
    render(<SelectionActionBar {...barProps} />)
    expect(screen.queryByTestId("bulk-move")).toBeNull()
    expect(screen.queryByRole("button", { name: "グループを移動" })).toBeNull()
    expect(screen.getByTestId("bulk-delete")).toBeTruthy()
  })

  it("処理中はすべてのボタンを押せない", () => {
    render(<SelectionActionBar {...barProps} disabled />)
    for (const id of ["bulk-delete", "bulk-create-list", "bulk-add-to-list", "bulk-tag", "selection-cancel"]) {
      expect((screen.getByTestId(id) as HTMLButtonElement).disabled).toBe(true)
    }
  })
})

describe("BulkTagSheet", () => {
  const tags = [
    { id: "t-veg", name: "野菜", groupId: "g1" },
    { id: "t-other", name: "別のグループ", groupId: "g2" },
  ]

  function open(onApply = vi.fn(), disabled = false) {
    render(<BulkTagSheet isOpen onClose={noop} tags={tags} groupId="g1" disabled={disabled} onApply={onApply} />)
    return onApply
  }

  function addNew(name: string) {
    fireEvent.change(screen.getByTestId("bulk-tag-new-input"), { target: { value: name } })
    fireEvent.click(screen.getByTestId("bulk-tag-new-add"))
  }

  it("今のスコープのタグだけを出し、選んだタグを「つける」で返す", () => {
    const onApply = open()
    expect(screen.queryByText("別のグループ")).toBeNull()
    expect((screen.getByTestId("bulk-tag-apply") as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByTestId("bulk-tag-option-t-veg"))
    expect(screen.getByTestId("bulk-tag-option-t-veg").getAttribute("aria-pressed")).toBe("true")
    fireEvent.click(screen.getByTestId("bulk-tag-apply"))
    expect(onApply).toHaveBeenCalledWith(["t-veg"])
  })

  it("タグのシートで新しいタグを作ってつける", async () => {
    const onApply = open()
    expect(screen.getByTestId("bulk-tag-new-input").getAttribute("placeholder")).toBe("新しいタグ")
    addNew("お菓子")
    await waitFor(() => expect(screen.getByTestId("bulk-tag-option-t-new").getAttribute("aria-pressed")).toBe("true"))
    expect(h.createTag).toHaveBeenCalledWith({ name: "お菓子", groupId: "g1" })
    fireEvent.click(screen.getByTestId("bulk-tag-apply"))
    expect(onApply).toHaveBeenCalledWith(["t-new"])
  })

  it("同じ名前のタグがあれば新しく作らずにそれを選ぶ", async () => {
    open()
    addNew(" 野菜 ")
    await waitFor(() => expect(screen.getByTestId("bulk-tag-option-t-veg").getAttribute("aria-pressed")).toBe("true"))
    expect(h.createTag).not.toHaveBeenCalled()
  })

  it("新しいタグを作れなかったらシートを開いたまま知らせる", async () => {
    h.createTag.mockRejectedValue(new Error("boom"))
    const onApply = open()
    addNew("お菓子")
    await waitFor(() => expect(h.showError).toHaveBeenCalledWith("タグを作れませんでした"))
    expect(screen.getByTestId("bulk-tag-sheet")).toBeTruthy()
    expect((screen.getByTestId("bulk-tag-new-input") as HTMLInputElement).value).toBe("お菓子")
    expect(onApply).not.toHaveBeenCalled()
  })

  it("処理中は「つける」を押せない", () => {
    open(vi.fn(), true)
    expect((screen.getByTestId("bulk-tag-apply") as HTMLButtonElement).disabled).toBe(true)
  })
})

describe("useItemSelection", () => {
  function setup(initial: { visibleIds: string[]; scopeKey: string; frozen?: boolean }) {
    return renderHook((props) => useItemSelection(props), { initialProps: initial })
  }

  it("選ぶ・外すを切り替え、0 件で選ぶモードを抜ける", () => {
    const { result } = setup({ visibleIds: ["a", "b"], scopeKey: "p" })
    act(() => result.current.toggle("a"))
    act(() => result.current.toggle("b"))
    expect(result.current.selectedIds).toEqual(["a", "b"])
    act(() => result.current.toggle("b"))
    expect(result.current.selectedIds).toEqual(["a"])
    act(() => result.current.toggle("a"))
    expect(result.current.isSelecting).toBe(false)
  })

  it("一覧から外れた商品は外し、一覧に戻っても選ばれない", () => {
    const { result, rerender } = setup({ visibleIds: ["a", "b"], scopeKey: "p" })
    act(() => result.current.toggle("a"))
    act(() => result.current.toggle("b"))
    rerender({ visibleIds: ["a"], scopeKey: "p" })
    expect(result.current.selectedIds).toEqual(["a"])
    rerender({ visibleIds: ["a", "b"], scopeKey: "p" })
    expect(result.current.selectedIds).toEqual(["a"])
  })

  it("スコープが変わったらすべて外し、戻しても選ばれない", () => {
    const { result, rerender } = setup({ visibleIds: ["a"], scopeKey: "p" })
    act(() => result.current.toggle("a"))
    rerender({ visibleIds: ["x"], scopeKey: "g" })
    expect(result.current.isSelecting).toBe(false)
    rerender({ visibleIds: ["a"], scopeKey: "p" })
    expect(result.current.isSelecting).toBe(false)
  })

  it("処理中（frozen）は一覧から消えても外さない", () => {
    const { result, rerender } = setup({ visibleIds: ["a", "b"], scopeKey: "p" })
    act(() => result.current.toggle("a"))
    act(() => result.current.toggle("b"))
    rerender({ visibleIds: ["b"], scopeKey: "p", frozen: true })
    expect(result.current.selectedIds).toEqual(["a", "b"])
    act(() => result.current.clear())
    expect(result.current.isSelecting).toBe(false)
  })
})

describe("SelectionActionBar の位置（#295）", () => {
  it("選ぶモードのバーは下のナビ（下の safe-area を含む）の上に置く", () => {
    render(<SelectionActionBar {...barProps} />)
    const bar = screen.getByTestId("selection-count").closest(".fixed")!
    expect(bar).toHaveClass("bottom-[var(--bottom-nav-h)]")
    expect(bar).not.toHaveClass("bottom-16")
  })
})
