import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { act, cleanup, render, screen } from "@testing-library/react"
import { ThemeProvider, useTheme } from "../ThemeContext"

/**
 * ブラウザのテーマの色（<meta name="theme-color">）を、選んでいるテーマに合わせる（#295）。
 * React 19 は描いた <meta> を <head> に移す
 */
function themeColorMetas() {
  return Array.from(document.querySelectorAll('meta[name="theme-color"]'))
}

function BlueButton() {
  const { setTheme } = useTheme()
  return (
    <button type="button" onClick={() => setTheme("blue")}>
      ブルー
    </button>
  )
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  document.documentElement.removeAttribute("data-theme")
})

describe("ThemeProvider のブラウザのテーマの色", () => {
  it("最初の表示のテーマの色は既定のテーマの色", () => {
    render(<ThemeProvider>本文</ThemeProvider>)
    const metas = themeColorMetas()
    expect(metas).toHaveLength(1)
    expect(metas[0].getAttribute("content")).toBe("#c2410c")
  })

  it("テーマを切り替えるとブラウザのテーマの色も変わる", () => {
    render(
      <ThemeProvider>
        <BlueButton />
      </ThemeProvider>
    )
    act(() => {
      screen.getByRole("button", { name: "ブルー" }).click()
    })
    const metas = themeColorMetas()
    expect(metas).toHaveLength(1)
    expect(metas[0].getAttribute("content")).toBe("#2563eb")
  })

  it("保存してあったテーマを読み込むとブラウザのテーマの色も変わる", () => {
    localStorage.setItem("theme", "coral")
    render(<ThemeProvider>本文</ThemeProvider>)
    const metas = themeColorMetas()
    expect(metas).toHaveLength(1)
    expect(metas[0].getAttribute("content")).toBe("#e11d48")
  })

  it("保存してあった値がテーマでなければ既定のテーマの色のまま", () => {
    localStorage.setItem("theme", "unknown")
    render(<ThemeProvider>本文</ThemeProvider>)
    expect(themeColorMetas()[0].getAttribute("content")).toBe("#c2410c")
  })
})
