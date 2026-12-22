import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen } from "@testing-library/react"
import { KeyDialog } from "../KeyDialog"
import { polyfillDialog } from "./fakeE2ee"

/** 鍵の画面の枠（#299 の 2.3） */
beforeAll(polyfillDialog)
afterEach(cleanup)

/** ブラウザが cancel の preventDefault を無視して閉じたとき */
async function forceClose(dialog: HTMLElement) {
  await act(async () => {
    dialog.removeAttribute("open")
    dialog.dispatchEvent(new Event("close"))
  })
}

describe("KeyDialog", () => {
  it("閉じられない手順でブラウザに閉じられたら、開き直す", async () => {
    render(
      <KeyDialog title="暗号化の準備" testId="dialog">
        保存中
      </KeyDialog>
    )
    const dialog = screen.getByTestId("dialog")
    await forceClose(dialog)
    expect(dialog).toHaveAttribute("open")
    expect(document.body.style.overflow).toBe("hidden")
  })

  it("Esc では「あとで」と同じ手順を通し、片づけたら後ろの画面を動かせるように戻す", async () => {
    const onClose = vi.fn()
    const { unmount } = render(
      <KeyDialog title="暗号化の準備" testId="dialog" onClose={onClose}>
        説明
      </KeyDialog>
    )
    const cancel = new Event("cancel", { cancelable: true })
    await act(async () => void screen.getByTestId("dialog").dispatchEvent(cancel))
    expect(cancel.defaultPrevented).toBe(true)
    expect(onClose).toHaveBeenCalledTimes(1)
    unmount()
    expect(document.body.style.overflow).toBe("")
  })
})
