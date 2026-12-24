import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ConfirmSheet, type ConfirmSheetProps } from "../ConfirmSheet"

/** 取り消せない操作の確認のシート（#388） */
function deferred() {
  let resolve!: (value: boolean) => void
  const promise = new Promise<boolean>((res) => (resolve = res))
  return { promise, resolve }
}

const onClose = vi.fn()
const sheet = (props: Partial<ConfirmSheetProps> & Pick<ConfirmSheetProps, "actions">) => (
  <ConfirmSheet isOpen onClose={onClose} title="削除" {...props}>
    {(isBusy) => <p>{isBusy ? "途中" : "削除しますか？"}</p>}
  </ConfirmSheet>
)
const button = (name: string) => screen.getByRole("button", { name })
/** 描き直す前に続けて押す */
const press = (...names: string[]) =>
  act(async () => {
    const buttons = names.map(button)
    for (const target of buttons) target.click()
  })

afterEach(() => {
  cleanup()
  onClose.mockReset()
})

describe("ConfirmSheet", () => {
  it("続けて押しても、別のボタンを押しても、同時には 1 つだけ走る", async () => {
    const first = vi.fn(() => deferred().promise)
    const second = vi.fn(async () => true)
    render(sheet({ actions: [{ label: "全部", onConfirm: first }, { label: "一部", onConfirm: second }] }))
    await press("全部", "全部", "一部")
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).not.toHaveBeenCalled()
  })

  it("処理中は押したボタンの文を変え、どのボタンも押せず、閉じられない", async () => {
    const d = deferred()
    render(
      sheet({
        actions: [
          { label: "全部", busyLabel: "削除中...", onConfirm: () => d.promise },
          { label: "一部", busyLabel: "一部を削除中...", onConfirm: async () => true },
        ],
      })
    )
    await press("全部")
    expect(screen.getByText("途中")).toBeInTheDocument()
    for (const name of ["削除中...", "一部", "キャンセル"]) expect(button(name)).toBeDisabled()
    fireEvent.click(button("閉じる"))
    fireEvent.click(screen.getByTestId("bottom-sheet"))
    fireEvent.keyDown(window, { key: "Escape" })
    expect(onClose).not.toHaveBeenCalled()
  })

  it("できなかったら開いたままで、理由を出し、また押せて、閉じられる", async () => {
    const onConfirm = vi.fn(async () => false)
    const actions = [{ label: "削除する", onConfirm }]
    const { rerender } = render(sheet({ actions }))
    await press("削除する")
    rerender(sheet({ actions, error: { message: "削除できませんでした", testId: "why" } }))
    expect(screen.getByRole("alert")).toHaveTextContent("削除できませんでした")
    expect(onClose).not.toHaveBeenCalled()
    await press("削除する")
    expect(onConfirm).toHaveBeenCalledTimes(2)
    fireEvent.click(button("キャンセル"))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("できたあとは、画面を移るまで押せないまま。開き直すとまた押せる", async () => {
    const onConfirm = vi.fn(async () => true)
    const actions = [{ label: "削除する", onConfirm }]
    const { rerender } = render(sheet({ actions }))
    await press("削除する")
    expect(button("削除する")).toBeDisabled()
    await press("削除する")
    expect(onConfirm).toHaveBeenCalledTimes(1)

    rerender(sheet({ actions, isOpen: false }))
    rerender(sheet({ actions }))
    await press("削除する")
    expect(onConfirm).toHaveBeenCalledTimes(2)
  })

  it("キャンセルして閉じる動きの間に押しても走らない", async () => {
    const onConfirm = vi.fn(async () => true)
    const actions = [{ label: "削除する", onConfirm }]
    const { rerender } = render(sheet({ actions }))
    rerender(sheet({ actions, isOpen: false }))
    await press("削除する")
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it("より重い確認に変わったら、確定していた一番下をキャンセルにし、フォーカスもキャンセルに置く", async () => {
    const onConfirm = vi.fn(async () => false)
    const { rerender } = render(sheet({ actions: [{ label: "削除する", onConfirm }] }))
    const before = button("削除する")
    before.focus()
    await press("削除する")
    rerender(sheet({ actions: [{ label: "承知で削除", onConfirm }], isEscalated: true }))
    // 押している途中の操作（押したまま・Enter の押し続け）が続かないよう、別のボタンにする
    expect(before).not.toBeInTheDocument()
    const row = button("キャンセル").parentElement!
    expect([...row.children].map((child) => child.textContent)).toEqual(["承知で削除", "キャンセル"])
    // 横に並べると、前の確定の場所に重なる
    expect(row).not.toHaveClass("flex")
    expect(button("キャンセル")).toHaveFocus()
    // はみ出す画面でも一番下まで送るよう、シートの下の余白と同じ分を空ける（片方だけ変えると、場所がずれる）
    const bottomSpace = "[calc(1rem+env(safe-area-inset-bottom))]"
    expect(button("キャンセル")).toHaveClass(`scroll-mb-${bottomSpace}`)
    expect(screen.getByTestId("bottom-sheet-content")).toHaveClass(`pb-${bottomSpace}`)
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it("押せない指定のボタンは押せず、キャンセルはできる", async () => {
    const onConfirm = vi.fn(async () => true)
    render(sheet({ actions: [{ label: "削除する", disabled: true, onConfirm }] }))
    await press("削除する")
    expect(onConfirm).not.toHaveBeenCalled()
    expect(button("キャンセル")).toBeEnabled()
  })
})
