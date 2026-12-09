import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import path from "node:path"
import { THEMES } from "@/contexts/ThemeContext"

/**
 * globals.css のテーマのヘッダーの色・タッチの抑止・選べる本文（#295）
 */
const css = readFileSync(path.resolve(import.meta.dirname, "../globals.css"), "utf8")
// コメントを除いておく（コメントの中の文字に当たらないように）
const cssBody = css.replace(/\/\*[\s\S]*?\*\//g, "")

/** セレクタ（完全一致）の宣言のブロックを全部つなげて返す */
function blocksOf(selector: string): string {
  const out: string[] = []
  const re = /([^{}]+)\{([^{}]*)\}/g
  let m: RegExpExecArray | null
  while ((m = re.exec(cssBody)) !== null) {
    // 前の @import などの文（; まで）は外す
    const selectors = (m[1].split(";").pop() ?? "").split(",").map((s) => s.trim())
    if (selectors.includes(selector)) out.push(m[2])
  }
  return out.join("\n")
}

function varOf(selector: string, name: string): string | undefined {
  const m = blocksOf(selector).match(new RegExp(`${name}\\s*:\\s*([^;]+);`))
  return m?.[1].trim()
}

function luminance(hex: string): number {
  const v = hex.replace("#", "")
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16) / 255)
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

function contrastWithWhite(hex: string): number {
  return 1.05 / (luminance(hex) + 0.05)
}

const THEME_SELECTORS = [
  ":root",
  '[data-theme="orange"]',
  '[data-theme="terracotta"]',
  '[data-theme="coral"]',
  '[data-theme="blue"]',
]

describe("globals.css のヘッダーの色", () => {
  it("テーマごとのヘッダーの色は白い文字と 4.5:1 以上の比", () => {
    for (const selector of THEME_SELECTORS) {
      const bar = varOf(selector, "--theme-bar")
      expect(bar, selector).toMatch(/^#[0-9a-fA-F]{6}$/)
      expect(contrastWithWhite(bar!), selector).toBeGreaterThanOrEqual(4.5)
    }
  })

  it(":root の既定の色はオレンジのテーマと同じ", () => {
    expect(varOf(":root", "--theme-bar")).toBe(varOf('[data-theme="orange"]', "--theme-bar"))
  })

  it("THEMES の barColor と globals.css の --theme-bar が同じ", () => {
    for (const t of THEMES) {
      expect(varOf(`[data-theme="${t.id}"]`, "--theme-bar")?.toLowerCase(), t.id).toBe(
        t.barColor.toLowerCase()
      )
    }
  })

  it("下のナビの高さは 4rem に下の safe-area を足したもの", () => {
    expect(varOf(":root", "--bottom-nav-h")).toBe("calc(4rem + env(safe-area-inset-bottom))")
  })
})

describe("globals.css のタッチの抑止", () => {
  it("画面全体でハイライトと拡大と選択を止める", () => {
    const all = `${blocksOf("html")}\n${blocksOf("body")}`
    expect(all).toMatch(/-webkit-tap-highlight-color:\s*transparent/)
    expect(all).toMatch(/touch-action:\s*manipulation/)
    const body = blocksOf("body")
    expect(body).toMatch(/-webkit-touch-callout:\s*none/)
    expect(body).toMatch(/(^|[^-])user-select:\s*none/)
    expect(body).toMatch(/-webkit-user-select:\s*none/)
    expect(blocksOf("img")).toMatch(/-webkit-user-drag:\s*none/)
  })

  it("画面全体のゴムのスクロールを止めて背景はテーマの色", () => {
    expect(blocksOf("html")).toMatch(/overscroll-behavior:\s*none/)
    expect(blocksOf("body")).toMatch(/overscroll-behavior:\s*none/)
    expect(blocksOf("html")).toMatch(/background(-color)?:\s*var\(--theme-surface\)/)
  })

  it("入力欄と選べるようにした本文は選択できる", () => {
    for (const selector of ["input", "textarea", "[contenteditable]", ".selectable", ".selectable *"]) {
      const block = blocksOf(selector)
      expect(block, selector).toMatch(/(^|[^-])user-select:\s*text/)
      expect(block, selector).toMatch(/-webkit-user-select:\s*text/)
      expect(block, selector).toMatch(/-webkit-touch-callout:\s*default/)
    }
  })
})
