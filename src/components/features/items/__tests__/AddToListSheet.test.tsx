import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { SelectionActionBar } from "../SelectionActionBar"
import { AddToListSheet } from "../AddToListSheet"

/** 選んだ商品を進行中のリストに追加する（#293。catalog「商品を選ぶモード」・shopping「選んだ商品を進行中のリストに追加する」） */
afterEach(cleanup)

const noop = () => {}
const barProps = {
  count: 1,
  canMove: false,
  canAddToList: true,
  disabled: false,
  onDelete: noop,
  onCreateList: noop,
  onAddToList: noop,
  onMove: noop,
  onTag: noop,
  onCancel: noop,
}

describe("SelectionActionBar の「リストに追加」", () => {
  it("進行中のリストがあればリストに追加の操作を出し、押すと onAddToList を呼ぶ", () => {
    const onAddToList = vi.fn()
    render(<SelectionActionBar {...barProps} onAddToList={onAddToList} />)
    fireEvent.click(screen.getByRole("button", { name: "リストに追加" }))
    expect(onAddToList).toHaveBeenCalledTimes(1)
  })

  it("進行中のリストがなければ（canAddToList が false）リストに追加の操作を出さない", () => {
    render(<SelectionActionBar {...barProps} canAddToList={false} />)
    expect(screen.queryByTestId("bulk-add-to-list")).toBeNull()
    expect(screen.getByTestId("bulk-create-list")).toBeTruthy()
  })
})

describe("AddToListSheet", () => {
  const lists = [
    { id: "l1", name: "週末の買い物", itemCount: 3 },
    { id: "l2", name: "ドラッグストア", itemCount: 0 },
  ]

  it("タイトルと、渡されたリストを渡された順に名前と件数で出す", () => {
    render(<AddToListSheet isOpen onClose={noop} lists={lists} disabled={false} onSelect={noop} />)
    expect(screen.getByText("追加先のリスト")).toBeTruthy()
    const buttons = within(screen.getByTestId("add-to-list-targets")).getAllByRole("button")
    expect(buttons.map((b) => b.textContent)).toEqual(["週末の買い物3 件", "ドラッグストア0 件"])
  })

  it("リストを押すとそのリストの ID で onSelect を呼ぶ", () => {
    const onSelect = vi.fn()
    render(<AddToListSheet isOpen onClose={noop} lists={lists} disabled={false} onSelect={onSelect} />)
    fireEvent.click(screen.getByTestId("add-to-list-target-l2"))
    expect(onSelect).toHaveBeenCalledWith("l2")
  })

  it("処理中はリストのボタンを押せない", () => {
    const onSelect = vi.fn()
    render(<AddToListSheet isOpen onClose={noop} lists={lists} disabled onSelect={onSelect} />)
    const button = screen.getByTestId("add-to-list-target-l1") as HTMLButtonElement
    expect(button.disabled).toBe(true)
    fireEvent.click(button)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it("閉じていれば何も出さない", () => {
    render(<AddToListSheet isOpen={false} onClose={noop} lists={lists} disabled={false} onSelect={noop} />)
    expect(screen.queryByTestId("add-to-list-targets")).toBeNull()
  })
})
