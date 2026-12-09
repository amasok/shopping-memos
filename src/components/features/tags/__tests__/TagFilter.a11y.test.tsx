import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { TagFilter } from "../TagFilter"

/**
 * 絞り込みのチップの選択状態を、色だけでなく aria-pressed と ✓ の印でも伝える (#284)
 */
const tags = [
  { id: "a", name: "食品" },
  { id: "b", name: "日用品" },
]

const hasMark = (el: HTMLElement) => el.querySelector("svg.lucide-check") !== null

afterEach(cleanup)

describe("TagFilter: 選択状態", () => {
  it("何も選んでいなければ「すべて」が押された状態で、✓ が付く", () => {
    render(<TagFilter tags={tags} selectedTagId={null} onTagSelect={vi.fn()} />)
    const all = screen.getByRole("button", { name: "すべて" })
    expect(all).toHaveAttribute("aria-pressed", "true")
    expect(hasMark(all)).toBe(true)
    const food = screen.getByTestId("tag-filter-a")
    expect(food).toHaveAttribute("aria-pressed", "false")
    expect(hasMark(food)).toBe(false)
  })

  it("選んだタグだけが押された状態で、✓ が付く", () => {
    render(<TagFilter tags={tags} selectedTagId="b" onTagSelect={vi.fn()} />)
    expect(screen.getByRole("button", { name: "すべて" })).toHaveAttribute("aria-pressed", "false")
    expect(hasMark(screen.getByTestId("tag-filter-all"))).toBe(false)
    const daily = screen.getByTestId("tag-filter-b")
    expect(daily).toHaveAttribute("aria-pressed", "true")
    expect(hasMark(daily)).toBe(true)
    expect(screen.getByTestId("tag-filter-a")).toHaveAttribute("aria-pressed", "false")
  })

  it("✓ は読み上げず、ボタンの名前は変わらない", () => {
    render(<TagFilter tags={tags} selectedTagId="a" onTagSelect={vi.fn()} showItemCount={false} />)
    const food = screen.getByRole("button", { name: "食品", pressed: true })
    expect(food.querySelector("svg.lucide-check")).toHaveAttribute("aria-hidden", "true")
  })

  it("もう一度押すと選択を外す (振る舞いは変わらない)", () => {
    const onTagSelect = vi.fn()
    render(<TagFilter tags={tags} selectedTagId="a" onTagSelect={onTagSelect} />)
    fireEvent.click(screen.getByTestId("tag-filter-a"))
    expect(onTagSelect).toHaveBeenCalledWith(null)
  })

  it("label があれば、チップのまとまりの名前になる", () => {
    render(<TagFilter tags={tags} selectedTagId={null} onTagSelect={vi.fn()} label="タグで絞り込み" />)
    const group = screen.getByRole("group", { name: "タグで絞り込み" })
    expect(within(group).getByRole("button", { name: "すべて" })).toBeInTheDocument()
  })
})
