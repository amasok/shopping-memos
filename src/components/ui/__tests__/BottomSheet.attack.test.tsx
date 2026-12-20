// @vitest-environment node
import { describe, expect, it } from "vitest"
import { compile } from "@tailwindcss/node"
import { readFileSync } from "node:fs"
import path from "node:path"

/**
 * BottomSheet の中身の `p-4` と `pb-[calc(1rem+env(safe-area-inset-bottom))]` が同じ要素にあるとき、
 * 下の余白が safe-area を含む方に決まること（#295）。
 * クラスが両方あるだけでは足りず、生成される CSS で pb が p より後ろ（強い側）に出る必要がある
 */
const source = readFileSync(path.resolve(import.meta.dirname, "../BottomSheet.tsx"), "utf8")
const PB = "pb-[calc(1rem+env(safe-area-inset-bottom))]"

describe("BottomSheet のクラスの衝突", () => {
  it("中身のクラスは p-4 と下の safe-area の pb を両方持つ", () => {
    expect(source).toMatch(/("| )p-4( |")/)
    expect(source).toContain(PB)
  })

  it("生成される CSS では pb が p より後ろに出て、下の余白は safe-area を含む", async () => {
    const compiler = await compile('@import "tailwindcss";', {
      base: path.resolve(import.meta.dirname, "../../../.."),
      onDependency: () => {},
    })
    const css = compiler.build(["p-4", PB])
    const pIndex = css.indexOf(".p-4 {")
    const pbIndex = css.indexOf("padding-bottom: calc(1rem + env(safe-area-inset-bottom))")
    expect(pIndex).toBeGreaterThan(-1)
    expect(pbIndex).toBeGreaterThan(pIndex)
  })
})
