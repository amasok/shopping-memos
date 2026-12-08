import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import { TagFilter } from "../TagFilter"

/** TagFilter の a11y の境界 (#284) */
const tags = [
  { id: "a", name: "食品" },
  { id: "b", name: "日用品" },
]
const marks = (c: HTMLElement) => c.querySelectorAll("svg.lucide-check").length

afterEach(cleanup)

describe("TagFilter a11y: 境界", () => {
  it("存在しない id を選んでいても、押された状態も ✓ もどこにも付かない", () => {
    const { container } = render(<TagFilter tags={tags} selectedTagId="ghost" onTagSelect={vi.fn()} />)
    expect(container.querySelectorAll('[aria-pressed="true"]').length).toBe(0)
    expect(marks(container)).toBe(0)
  })

  it("label がなければ、group は aria-labelledby を持たない (壊れた参照にしない)", () => {
    render(<TagFilter tags={tags} selectedTagId={null} onTagSelect={vi.fn()} />)
    expect(screen.getByTestId("tag-filter")).not.toHaveAttribute("aria-labelledby")
  })

  it("label があれば、aria-labelledby の指す要素が実在する", () => {
    const { container } = render(<TagFilter tags={tags} selectedTagId={null} onTagSelect={vi.fn()} label="絞り込み" />)
    const id = screen.getByTestId("tag-filter").getAttribute("aria-labelledby")!
    expect(id).toBeTruthy()
    expect(container.ownerDocument.getElementById(id)).toHaveTextContent("絞り込み")
  })

  it("TagFilter を 2 つ並べても、見出しの id が重ならない", () => {
    const { container } = render(
      <>
        <TagFilter tags={tags} selectedTagId={null} onTagSelect={vi.fn()} label="A" />
        <TagFilter tags={tags} selectedTagId={null} onTagSelect={vi.fn()} label="B" />
      </>
    )
    const ids = Array.from(container.querySelectorAll("[id]")).map((e) => e.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(screen.getByRole("group", { name: "A" })).toBeInTheDocument()
    expect(screen.getByRole("group", { name: "B" })).toBeInTheDocument()
  })

  it("選択が変わっても ✓ はちょうど 1 つ", () => {
    const { container, rerender } = render(<TagFilter tags={tags} selectedTagId="a" onTagSelect={vi.fn()} />)
    expect(marks(container)).toBe(1)
    rerender(<TagFilter tags={tags} selectedTagId="b" onTagSelect={vi.fn()} />)
    expect(marks(container)).toBe(1)
    rerender(<TagFilter tags={tags} selectedTagId={null} onTagSelect={vi.fn()} />)
    expect(marks(container)).toBe(1)
  })

  it("件数を出していても、ボタンの名前に ✓ の文字が混ざらない", () => {
    render(<TagFilter tags={tags} selectedTagId="a" onTagSelect={vi.fn()} tagItemCounts={new Map([["a", 3]])} />)
    expect(screen.getByTestId("tag-filter-a").textContent).not.toMatch(/[✓✔]/)
  })
})
