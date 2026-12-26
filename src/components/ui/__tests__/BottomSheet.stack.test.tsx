import { useState } from "react"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { polyfillDialog } from "@/components/features/e2ee/__tests__/fakeE2ee"
import { useKeyLayer } from "@/hooks/useOverlay"
import { BottomSheet } from "../BottomSheet"
import { ConfirmDialog } from "../ConfirmDialog"

vi.mock("@/components/features/account/AccountDeletionBanner", () => ({ AccountDeletionBanner: () => null }))
import { KeyDialog } from "@/components/features/e2ee/KeyDialog"

/** シートの重なり（#388） */
const escape = (target: Element | Window = window) => fireEvent.keyDown(target, { key: "Escape" })
const overflow = () => document.body.style.overflow

beforeAll(polyfillDialog)
afterEach(() => {
  cleanup()
  document.body.style.overflow = ""
})

describe("重なったシートの Esc", () => {
  it("並べて置いた順によらず、後から開いた一番上だけが閉じる", () => {
    const closeFirst = vi.fn()
    const closeSecond = vi.fn()
    const view = (first: boolean, second: boolean) => (
      <>
        <BottomSheet isOpen={second} onClose={closeSecond}>後</BottomSheet>
        <BottomSheet isOpen={first} onClose={closeFirst}>先</BottomSheet>
      </>
    )
    const { rerender } = render(view(true, false))
    rerender(view(true, true))
    escape()
    expect(closeSecond).toHaveBeenCalledTimes(1)
    expect(closeFirst).not.toHaveBeenCalled()

    rerender(view(true, false))
    escape()
    expect(closeFirst).toHaveBeenCalledTimes(1)
    expect(closeSecond).toHaveBeenCalledTimes(1)
  })

  it("シートの下の層（選ぶモードなど）には届かず、シートが閉じると届く", () => {
    const onLayerKey = vi.fn()
    function Page({ isOpen }: { isOpen: boolean }) {
      useKeyLayer(true, onLayerKey)
      return <BottomSheet isOpen={isOpen} onClose={() => {}}>中身</BottomSheet>
    }
    const { rerender } = render(<Page isOpen={false} />)
    rerender(<Page isOpen />)
    escape()
    expect(onLayerKey).not.toHaveBeenCalled()
    rerender(<Page isOpen={false} />)
    escape()
    expect(onLayerKey).toHaveBeenCalledTimes(1)
  })

  it("確認のダイアログ（ConfirmDialog）が上にある間は、後ろのシートを閉じない", () => {
    const onClose = vi.fn()
    const view = (isConfirming: boolean) => (
      <BottomSheet isOpen onClose={onClose}>
        <ConfirmDialog isOpen={isConfirming} onClose={() => {}} onConfirm={() => {}} title="確認" message="本当に？" />
      </BottomSheet>
    )
    const { rerender } = render(view(true))
    escape(screen.getByText("本当に？"))
    expect(onClose).not.toHaveBeenCalled()
    rerender(view(false))
    escape()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("鍵の画面（KeyDialog）が上にある間は、後ろのシートを閉じない", () => {
    const onClose = vi.fn()
    render(
      <BottomSheet isOpen onClose={onClose}>
        <KeyDialog title="鍵" testId="key">鍵の中身</KeyDialog>
      </BottomSheet>
    )
    escape(screen.getByText("鍵の中身"))
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe("重なったシートと背景のスクロール", () => {
  it("どの順に閉じても、最後の 1 枚が閉じたときに元の値に戻す", () => {
    document.body.style.overflow = "clip"
    const view = (first: boolean, second: boolean) => (
      <>
        <BottomSheet isOpen={first} onClose={() => {}}>先</BottomSheet>
        <BottomSheet isOpen={second} onClose={() => {}}>後</BottomSheet>
      </>
    )
    const { rerender } = render(view(true, true))
    rerender(view(false, true))
    expect(overflow()).toBe("hidden")
    rerender(view(false, false))
    expect(overflow()).toBe("clip")

    rerender(view(true, false))
    // 1 枚を閉じると同時に、もう 1 枚を開く
    rerender(view(false, true))
    expect(overflow()).toBe("hidden")
  })

  it("鍵の画面より先にシートが閉じても止めたままで、鍵の画面が閉じたら戻る", () => {
    const view = (isOpen: boolean, hasKey: boolean) => (
      <>
        <BottomSheet isOpen={isOpen} onClose={() => {}}>中身</BottomSheet>
        {hasKey && <KeyDialog title="鍵" testId="key">鍵の中身</KeyDialog>}
      </>
    )
    const { rerender } = render(view(true, false))
    rerender(view(true, true))
    rerender(view(false, true))
    expect(overflow()).toBe("hidden")
    rerender(view(false, false))
    expect(overflow()).toBe("")
  })
})

describe("シートの役割とフォーカス", () => {
  function Page({ autoFocus = false }: { autoFocus?: boolean }) {
    const [isOpen, setIsOpen] = useState(false)
    return (
      <>
        <button onClick={() => setIsOpen(true)}>開く</button>
        <BottomSheet isOpen={isOpen} onClose={() => setIsOpen(false)} title="追加">
          <input aria-label="名前" autoFocus={autoFocus} />
          <button>保存</button>
        </BottomSheet>
      </>
    )
  }
  const open = () => {
    const opener = screen.getByRole("button", { name: "開く" })
    opener.focus()
    fireEvent.click(opener)
    return opener
  }

  it("見出しを名前に持つダイアログになり、開くとフォーカスを受け、閉じると開いたボタンに戻す", () => {
    render(<Page />)
    const opener = open()
    const dialog = screen.getByRole("dialog", { name: "追加" })
    expect(dialog).toHaveAttribute("aria-modal", "true")
    expect(dialog).toHaveFocus()
    escape()
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(opener).toHaveFocus()
  })

  it("中身の autoFocus を奪わず、閉じると開いたボタンに戻す", () => {
    render(<Page autoFocus />)
    const opener = open()
    expect(screen.getByLabelText("名前")).toHaveFocus()
    escape()
    expect(opener).toHaveFocus()
  })

  it("閉じるときに別の所へ移したフォーカスは、そのままにする", () => {
    function Moving() {
      const [isOpen, setIsOpen] = useState(false)
      return (
        <>
          <button onClick={() => setIsOpen(true)}>開く</button>
          <h2 id="next" tabIndex={-1}>次</h2>
          <BottomSheet isOpen={isOpen} onClose={() => {
            setIsOpen(false)
            document.getElementById("next")?.focus()
          }}>中身</BottomSheet>
        </>
      )
    }
    render(<Moving />)
    open()
    escape()
    expect(screen.getByText("次")).toHaveFocus()
  })

  it("背景を押して閉じても、開いたボタンに戻す", () => {
    render(<main tabIndex={-1}><Page /></main>)
    const opener = open()
    // ブラウザは、背景を押したときに、シートを囲む main にフォーカスを移す
    screen.getByRole("main").focus()
    expect(screen.getByRole("main")).toHaveFocus()
    fireEvent.click(screen.getByTestId("bottom-sheet"))
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(opener).toHaveFocus()
  })

  describe("開いたまま、シートごと消えたとき", () => {
    /** 開いている間だけシートを置く。hasOpener が false なら、開いたボタンも一緒に消える */
    function Mounted({ hasOpener = true }: { hasOpener?: boolean }) {
      const [isOpen, setIsOpen] = useState(false)
      return (
        <main tabIndex={-1}>
          {(hasOpener || isOpen) && <button onClick={() => setIsOpen(true)}>開く</button>}
          {isOpen && <BottomSheet isOpen onClose={() => setIsOpen(false)}>中身</BottomSheet>}
        </main>
      )
    }

    it("Esc でも背景でも、開いたボタンに戻す", () => {
      render(<Mounted />)
      const opener = open()
      escape()
      expect(screen.queryByTestId("bottom-sheet")).toBeNull()
      expect(opener).toHaveFocus()

      open()
      screen.getByRole("main").focus()
      fireEvent.click(screen.getByTestId("bottom-sheet"))
      expect(screen.queryByTestId("bottom-sheet")).toBeNull()
      expect(opener).toHaveFocus()
    })

    it("開いたボタンも一緒に消えたら、画面の本文に移す", () => {
      const { rerender } = render(<Mounted />)
      open()
      rerender(<Mounted hasOpener={false} />)
      escape()
      expect(screen.queryByText("開く")).toBeNull()
      expect(screen.getByRole("main")).toHaveFocus()
    })
  })

  describe("開いたボタンに戻せないとき", () => {
    /** 開いた後に、開いたボタンを消すか、押せなくできる */
    function Vanishing({ isGone = false, isDisabled = false }: { isGone?: boolean; isDisabled?: boolean }) {
      const [isOpen, setIsOpen] = useState(false)
      return (
        <main tabIndex={-1}>
          <ul>{!isGone && <li><button disabled={isDisabled} onClick={() => setIsOpen(true)}>開く</button></li>}</ul>
          <BottomSheet isOpen={isOpen} onClose={() => setIsOpen(false)}>中身</BottomSheet>
        </main>
      )
    }

    it.each([
      ["消えて", { isGone: true }],
      ["押せなくなって", { isDisabled: true }],
    ])("%sいたら、画面の本文に移す", (_label, props) => {
      const { rerender } = render(<Vanishing />)
      open()
      rerender(<Vanishing {...props} />)
      escape()
      expect(screen.getByRole("main")).toHaveFocus()
    })

    it("下のシートの中のボタンが消えていたら、下のシートに移す", () => {
      function Stacked({ isGone = false }: { isGone?: boolean }) {
        const [isOpen, setIsOpen] = useState(false)
        return (
          <main tabIndex={-1}>
            <BottomSheet isOpen onClose={() => {}} title="下">
              {!isGone && <button onClick={() => setIsOpen(true)}>開く</button>}
            </BottomSheet>
            <BottomSheet isOpen={isOpen} onClose={() => setIsOpen(false)} title="上">中身</BottomSheet>
          </main>
        )
      }
      const { rerender } = render(<Stacked />)
      open()
      expect(screen.getByRole("dialog", { name: "上" })).toHaveFocus()
      rerender(<Stacked isGone />)
      escape()
      expect(screen.getByRole("dialog", { name: "下" })).toHaveFocus()
    })
  })

  it("Tab はシートの中で回り、外に出ない", () => {
    render(<Page />)
    const opener = open()
    const dialog = within(screen.getByRole("dialog"))
    const first = dialog.getByRole("button", { name: "閉じる" })
    const last = dialog.getByRole("button", { name: "保存" })
    last.focus()
    fireEvent.keyDown(last, { key: "Tab" })
    expect(first).toHaveFocus()
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true })
    expect(last).toHaveFocus()
    // 押したボタンが押せなくなるなどで、外に出てしまったとき
    opener.focus()
    fireEvent.keyDown(opener, { key: "Tab" })
    expect(first).toHaveFocus()
  })
})
