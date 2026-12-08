import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import type { Tag } from "@/lib/db"

/**
 * ItemSelector のタグのチップの選択状態と、「数量」の見出しの結び付き (#284)
 */
vi.mock("@/hooks/data", () => ({ useTagMutations: () => ({ createTag: vi.fn() }) }))

import { ItemSelector } from "../ItemSelector"

const tag = (id: string, name: string): Tag => ({ id, name, createdAt: new Date(), updatedAt: new Date() })

afterEach(cleanup)

describe("ItemSelector: タグのチップ", () => {
  it("選ぶと aria-pressed が true になり ✓ が付き、外すと戻る", () => {
    render(<ItemSelector existingItems={[]} tags={[tag("t1", "食品")]} onSubmit={vi.fn()} />)
    const chip = screen.getByRole("button", { name: "食品" })
    expect(chip).toHaveAttribute("aria-pressed", "false")
    expect(chip.querySelector("svg.lucide-check")).toBeNull()

    fireEvent.click(chip)
    expect(chip).toHaveAttribute("aria-pressed", "true")
    expect(chip.querySelector("svg.lucide-check")).toHaveAttribute("aria-hidden", "true")

    fireEvent.click(chip)
    expect(chip).toHaveAttribute("aria-pressed", "false")
    expect(chip.querySelector("svg.lucide-check")).toBeNull()
  })

  it("チップのまとまりは「タグ」という名前の group", () => {
    render(<ItemSelector existingItems={[]} tags={[tag("t1", "食品")]} onSubmit={vi.fn()} />)
    const group = screen.getByRole("group", { name: "タグ" })
    expect(within(group).getByRole("button", { name: "食品" })).toBeInTheDocument()
  })
})

describe("ItemSelector: 数量", () => {
  it("± のボタンと表示は「数量」という名前の group に入り、表示は aria-live", () => {
    render(<ItemSelector existingItems={[]} tags={[]} onSubmit={vi.fn()} />)
    const group = screen.getByRole("group", { name: "数量" })
    within(group).getByRole("button", { name: "数量を減らす" })
    fireEvent.click(within(group).getByRole("button", { name: "数量を増やす" }))
    const display = within(group).getByText("2")
    expect(display).toHaveAttribute("aria-live", "polite")
  })
})
