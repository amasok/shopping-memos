import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { EditableTitle, EditableTitleError, useEditableTitle } from "../EditableTitle"

/** ヘッダーの名前の編集（#388）。リストとグループの画面で使う */
const onSave = vi.fn<(name: string) => Promise<boolean>>()

function Title({ value = "買い物", isDisabled = false, canEdit = true }) {
  const title = useEditableTitle({ kind: "listName", value, onSave, isDisabled })
  return (
    <>
      <EditableTitle title={title} fallback="買い物中" canEdit={canEdit} testId="name" />
      <EditableTitleError title={title} />
    </>
  )
}
const input = () => screen.getByTestId("name-input")
const start = () => fireEvent.click(screen.getByTestId("name"))
const type = (value: string) => fireEvent.change(input(), { target: { value } })
const enter = () => act(async () => void fireEvent.keyDown(input(), { key: "Enter" }))

beforeEach(() => void onSave.mockReset().mockResolvedValue(true))
afterEach(cleanup)

describe("EditableTitle", () => {
  it("前後の空白を除いて保存し、編集を終える。空では保存しない", async () => {
    render(<Title />)
    start()
    type("  ")
    await enter()
    expect(onSave).not.toHaveBeenCalled()
    type(" 週末 ")
    await enter()
    expect(onSave.mock.calls).toEqual([["週末"]])
    expect(screen.queryByTestId("name-input")).toBeNull()
  })

  it("編集中に今の名前が変わっても入力は戻らない。Escape でやめると今の名前を出す", () => {
    const { rerender } = render(<Title />)
    start()
    type("週末")
    rerender(<Title value="平日" />)
    expect(input()).toHaveValue("週末")
    fireEvent.keyDown(input(), { key: "Escape" })
    expect(screen.getByTestId("name")).toHaveTextContent("平日")
  })

  it("保存できなければ、入力を残して編集を続ける", async () => {
    onSave.mockResolvedValue(false)
    render(<Title />)
    start()
    type("週末")
    await enter()
    expect(input()).toHaveValue("週末")
  })

  it("保存の間は二重に保存せず、その間に書き足した分を消さない", async () => {
    let finish!: (saved: boolean) => void
    onSave.mockReturnValue(new Promise((resolve) => (finish = resolve)))
    render(<Title />)
    start()
    type("週末")
    await enter()
    await enter()
    expect(onSave).toHaveBeenCalledTimes(1)
    type("週末の買い物")
    await act(async () => finish(true))
    expect(input()).toHaveValue("週末の買い物")
  })

  it("書けない名前は保存せず理由を出し、直すと消える", async () => {
    render(<Title />)
    start()
    type("\u200b")
    await enter()
    expect(onSave).not.toHaveBeenCalled()
    expect(input()).toHaveAccessibleDescription("見えない文字だけのリスト名は使えません")
    type("週末")
    expect(screen.queryByTestId("field-error")).toBeNull()
  })

  it("編集の途中で押せなくなったら、Enter でも保存しない", async () => {
    const { rerender } = render(<Title />)
    start()
    type("週末")
    rerender(<Title isDisabled />)
    expect(screen.getByTestId("name-save")).toBeDisabled()
    await enter()
    expect(onSave).not.toHaveBeenCalled()
  })

  it("編集できない人には名前だけを出す。名前がなければ代わりの文を出す", () => {
    render(<Title value="" canEdit={false} />)
    expect(screen.getByTestId("name")).toBeDisabled()
    expect(screen.getByTestId("name")).toHaveTextContent("買い物中")
  })
})
