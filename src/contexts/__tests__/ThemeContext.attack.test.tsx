import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { act, cleanup, render, screen } from "@testing-library/react"
import { THEMES, ThemeProvider, useTheme, type ThemeType } from "../ThemeContext"

/**
 * theme-color の meta を壊しにいく（#295）: 切り替えの連打・不正な保存値・アンマウント
 */
const metas = () => Array.from(document.querySelectorAll('meta[name="theme-color"]'))

function Switcher() {
  const { setTheme } = useTheme()
  return (
    <>
      {THEMES.map((t) => (
        <button key={t.id} type="button" onClick={() => setTheme(t.id)}>
          {t.id}
        </button>
      ))}
    </>
  )
}

beforeEach(() => localStorage.clear())
afterEach(() => {
  cleanup()
  localStorage.clear()
  document.documentElement.removeAttribute("data-theme")
})

describe("ThemeProvider の theme-color（壊しにいく）", () => {
  it("テーマを何度切り替えても meta は 1 つで、最後に選んだテーマの色になる", () => {
    render(
      <ThemeProvider>
        <Switcher />
      </ThemeProvider>
    )
    const order: ThemeType[] = ["blue", "coral", "terracotta", "orange", "blue", "blue", "coral"]
    for (const id of order) {
      act(() => screen.getByRole("button", { name: id }).click())
      expect(metas()).toHaveLength(1)
      const expected = THEMES.find((t) => t.id === id)!.barColor
      expect(metas()[0].getAttribute("content")).toBe(expected)
      expect(document.documentElement.getAttribute("data-theme")).toBe(id)
    }
  })

  it("どのテーマでも meta の色は THEMES の barColor と同じ", () => {
    for (const t of THEMES) {
      localStorage.setItem("theme", t.id)
      const { unmount } = render(<ThemeProvider>本文</ThemeProvider>)
      expect(metas()).toHaveLength(1)
      expect(metas()[0].getAttribute("content")).toBe(t.barColor)
      unmount()
    }
  })

  it.each(["", " ", "BLUE", "Blue ", "constructor", "__proto__", "toString", "null", "undefined", "{\"id\":\"blue\"}", "<script>", "blue;"])(
    "保存してあった値が %j のときは既定のテーマの色で、data-theme も既定になる",
    (value) => {
      localStorage.setItem("theme", value)
      render(<ThemeProvider>本文</ThemeProvider>)
      expect(metas()).toHaveLength(1)
      expect(metas()[0].getAttribute("content")).toBe("#c2410c")
      expect(document.documentElement.getAttribute("data-theme")).toBe("orange")
    }
  )

  it("アンマウントしたら meta は残らない", () => {
    const { unmount } = render(<ThemeProvider>本文</ThemeProvider>)
    expect(metas()).toHaveLength(1)
    unmount()
    expect(metas()).toHaveLength(0)
  })

  it("再び描いても meta が増えない", () => {
    const { rerender } = render(<ThemeProvider>1</ThemeProvider>)
    rerender(<ThemeProvider>2</ThemeProvider>)
    rerender(<ThemeProvider>3</ThemeProvider>)
    expect(metas()).toHaveLength(1)
  })
})
