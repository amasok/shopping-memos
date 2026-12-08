import { describe, it, expect } from "vitest"
import { render, screen } from "@testing-library/react"
import { Checkbox } from "../Checkbox"

const RING_CLASSES = [
  "peer-focus-visible:ring-2",
  "peer-focus-visible:ring-blue-500",
  "peer-focus-visible:ring-offset-2",
]

/** 入力の後ろの兄弟の、見た目の箱を返す */
function visualBox(input: HTMLElement): HTMLElement {
  const box = input.nextElementSibling
  if (!(box instanceof HTMLElement)) throw new Error("見た目の箱がない")
  return box
}

describe("Checkbox のフォーカスの見え方 (#264)", () => {
  it("キーボードでフォーカスすると見た目の箱にリングが出る", () => {
    render(<Checkbox label="牛乳" checked={false} onChange={() => {}} />)
    const input = screen.getByRole("checkbox", { name: "牛乳" })
    // 入力は peer で、見た目の箱はその後ろの兄弟（peer-focus-visible が効く並び）
    expect(input.className).toContain("peer")
    expect(input.className).toContain("sr-only")
    const box = visualBox(input)
    for (const c of RING_CLASSES) expect(box.className).toContain(c)
  })

  it("チェックしていてもしていなくてもリングが付く", () => {
    render(
      <>
        <Checkbox label="済み" checked onChange={() => {}} />
        <Checkbox label="まだ" checked={false} onChange={() => {}} />
      </>
    )
    for (const name of ["済み", "まだ"]) {
      const box = visualBox(screen.getByRole("checkbox", { name }))
      for (const c of RING_CLASSES) expect(box.className).toContain(c)
    }
  })
})

describe("Checkbox のラベルと入力の結び付き (#264)", () => {
  it("id を渡さなくてもラベルから入力が見つかる", () => {
    const { container } = render(<Checkbox label="牛乳" checked={false} onChange={() => {}} />)
    const input = screen.getByLabelText("牛乳")
    expect(input.id).not.toBe("")
    expect(container.querySelector("label")).toHaveAttribute("for", input.id)
  })

  it("同じ画面の 2 つのチェックボックスは id が重ならない", () => {
    const { container } = render(
      <>
        <Checkbox label="牛乳" checked={false} onChange={() => {}} />
        <Checkbox label="卵" checked={false} onChange={() => {}} />
      </>
    )
    const a = screen.getByRole("checkbox", { name: "牛乳" })
    const b = screen.getByRole("checkbox", { name: "卵" })
    expect(a.id).not.toBe(b.id)
    const labels = container.querySelectorAll("label")
    expect(labels[0]).toHaveAttribute("for", a.id)
    expect(labels[1]).toHaveAttribute("for", b.id)
  })

  it("同じ name を渡しても id は重ならない", () => {
    render(
      <>
        <Checkbox label="牛乳" name="item" checked={false} onChange={() => {}} />
        <Checkbox label="卵" name="item" checked={false} onChange={() => {}} />
      </>
    )
    const a = screen.getByRole("checkbox", { name: "牛乳" })
    const b = screen.getByRole("checkbox", { name: "卵" })
    expect(a.id).not.toBe(b.id)
  })

  it("id を渡すとその id を使う", () => {
    const { container } = render(<Checkbox id="x" label="牛乳" checked={false} onChange={() => {}} />)
    expect(screen.getByRole("checkbox", { name: "牛乳" }).id).toBe("x")
    expect(container.querySelector("label")).toHaveAttribute("for", "x")
  })
})
