import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, screen } from "@testing-library/react"
import { BottomSheet } from "../BottomSheet"

/**
 * キーボードが出たときのシートの位置（#368）。
 * jsdom にはキーボードも配置もないので、visualViewport と大きさを差し替えて確かめる。実際の見え方は実機で確かめる
 */
class FakeViewport extends EventTarget {
  height = 800
  offsetTop = 0
  scale = 1
}

let viewport: FakeViewport

function change(values: Partial<Pick<FakeViewport, "height" | "offsetTop" | "scale">>, type = "resize") {
  act(() => {
    Object.assign(viewport, values)
    viewport.dispatchEvent(new Event(type))
  })
}

function rect(top: number, bottom: number): DOMRect {
  return { top, bottom, height: bottom - top } as DOMRect
}

beforeEach(() => {
  viewport = new FakeViewport()
  vi.stubGlobal("visualViewport", viewport)
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(800)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function open() {
  render(
    <BottomSheet isOpen onClose={() => {}}>
      <input aria-label="商品名" autoFocus />
    </BottomSheet>
  )
  return { sheet: screen.getByTestId("bottom-sheet"), panel: screen.getByTestId("bottom-sheet-panel") }
}

describe("キーボードが出たときの BottomSheet", () => {
  it("見えている範囲が下にずれても、その範囲の中にシートを置く", () => {
    const { sheet, panel } = open()
    change({ height: 450, offsetTop: 350 })
    expect(sheet.style.paddingTop).toBe("350px")
    expect(sheet.style.paddingBottom).toBe("0px")
    expect(panel.style.maxHeight).toContain("100%")

    change({ offsetTop: 0 }, "scroll")
    expect(sheet.style.paddingTop).toBe("0px")
    expect(sheet.style.paddingBottom).toBe("350px")
  })

  it("キーボードが閉じると元の位置に戻る", () => {
    const { sheet, panel } = open()
    change({ height: 450 })
    change({ height: 800 })
    expect(sheet.style.paddingBottom).toBe("")
    expect(panel.style.maxHeight).toBe("")
  })

  it("アドレスバーの出入りや指での拡大では動かさない", () => {
    const { sheet } = open()
    change({ height: 744 })
    expect(sheet.style.paddingBottom).toBe("")
    change({ height: 400, scale: 2 })
    expect(sheet.style.paddingBottom).toBe("")
  })

  it.each([
    // 中身の見える所は 100〜450px (高さ 350px)。欄 (50px) は 250〜300px に来る
    ["上に隠れていれば中ほどに動かす", rect(40, 90), 100 + 40 - 250],
    ["下に隠れていれば中ほどに動かす", rect(440, 490), 100 + 440 - 250],
    ["下に張り付くボタンの帯に掛かっていれば中ほどに動かす", rect(350, 400), 100 + 350 - 250],
    ["シートより高ければ上の端を見せる", rect(460, 960), 100 + 460 - 100],
    ["見えていれば動かさない", rect(200, 250), 100],
  ])("縮んだとき、入力中の欄が%s", (_, field, expected) => {
    open()
    const content = screen.getByTestId("bottom-sheet-content")
    content.scrollTop = 100
    vi.spyOn(content, "getBoundingClientRect").mockReturnValue(rect(100, 450))
    vi.spyOn(screen.getByLabelText("商品名"), "getBoundingClientRect").mockReturnValue(field)
    change({ height: 450 })
    expect(content.scrollTop).toBe(expected)
  })

  it("visualViewport のないブラウザでも開ける", () => {
    vi.stubGlobal("visualViewport", null)
    const { sheet } = open()
    expect(sheet.style.paddingTop).toBe("")
  })
})
