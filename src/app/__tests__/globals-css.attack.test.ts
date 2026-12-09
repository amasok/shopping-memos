import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import path from "node:path"
import { THEMES } from "@/contexts/ThemeContext"

/**
 * THEMES と globals.css のずれを壊しにいく（#295）
 */
const css = readFileSync(path.resolve(import.meta.dirname, "../globals.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")

function lum(hex: string) {
  const v = hex.replace("#", "")
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16) / 255)
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

describe("THEMES と globals.css のずれ", () => {
  it("globals.css の data-theme の種類と THEMES の id が過不足なく同じ", () => {
    const inCss = [...css.matchAll(/\[data-theme="([^"]+)"\]\s*\{/g)].map((m) => m[1]).sort()
    expect(inCss).toEqual(THEMES.map((t) => t.id).sort())
  })

  it("data-theme のブロックはそれぞれ --theme-bar を 1 つだけ持つ", () => {
    for (const t of THEMES) {
      const block = css.match(new RegExp(`\\[data-theme="${t.id}"\\]\\s*\\{([^}]*)\\}`))![1]
      expect(block.match(/--theme-bar\s*:/g), t.id).toHaveLength(1)
    }
  })

  it("THEMES の barColor 自体が白い文字と 4.5:1 以上で、6 桁の 16 進", () => {
    for (const t of THEMES) {
      expect(t.barColor, t.id).toMatch(/^#[0-9a-fA-F]{6}$/)
      expect(1.05 / (lum(t.barColor) + 0.05), t.id).toBeGreaterThanOrEqual(4.5)
    }
  })

  it("barColor は 4 つとも別の色", () => {
    expect(new Set(THEMES.map((t) => t.barColor.toLowerCase())).size).toBe(THEMES.length)
  })

  it("選べるようにした本文のルールは body の user-select: none より後ろに書いてある", () => {
    expect(css.indexOf(".selectable")).toBeGreaterThan(css.search(/user-select:\s*none/))
  })
})
