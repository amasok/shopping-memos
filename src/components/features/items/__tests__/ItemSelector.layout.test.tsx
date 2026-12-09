import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { ShoppingItem, Tag } from "@/lib/db"

/**
 * 商品を選ぶ画面の一覧とボタンの大きさ（#260。shopping「商品を選ぶ画面の一覧とボタンの大きさ」）
 * jsdom では大きさを測れないので、クラスで確かめる（実際の大きさは E2E）
 */
vi.mock("@/hooks/data", () => ({ useTagMutations: () => ({ createTag: vi.fn() }) }))

import { ItemSelector } from "../ItemSelector"

const at = new Date()
const TAGS: Tag[] = [{ id: "t1", name: "食", createdAt: at, updatedAt: at }]
const ITEMS: ShoppingItem[] = Array.from({ length: 30 }, (_, i) => ({
  id: `i${i}`, name: `商品${i}`, quantity: 1, tagIds: ["t1"], createdAt: at, updatedAt: at,
}))

/** 押す場所が縦横 44px 以上になるクラス（h-11/w-11 か min-h-11/min-w-11） */
function expectTouchTarget(el: HTMLElement) {
  const cls = el.className
  expect(cls).toMatch(/(^|\s)(min-)?h-11(\s|$)/)
  expect(cls).toMatch(/(^|\s)(min-)?w-11(\s|$)/)
}

afterEach(cleanup)

describe("商品を選ぶ画面の一覧とボタンの大きさ", () => {
  it("一覧は中で高さを固定しない", () => {
    render(<ItemSelector existingItems={ITEMS} tags={TAGS} onSubmit={vi.fn()} />)
    const list = screen.getByTestId("existing-items-list")
    expect(list.className).not.toMatch(/max-h-/)
    expect(list.className).not.toMatch(/overflow-y-auto/)
  })

  it("送信のボタンの行はスクロールの下端に留まる", () => {
    render(<ItemSelector existingItems={ITEMS} tags={TAGS} onSubmit={vi.fn()} />)
    const row = screen.getByTestId("item-selector-submit").parentElement as HTMLElement
    expect(row.className).toMatch(/(^|\s)sticky(\s|$)/)
    expect(row.className).toMatch(/(^|\s)bottom-0(\s|$)/)
  })

  it("数量の ± と絞り込みのチップは 44px 以上", () => {
    render(<ItemSelector existingItems={ITEMS} tags={TAGS} onSubmit={vi.fn()} />)
    expectTouchTarget(screen.getByRole("button", { name: "すべて" }))
    expectTouchTarget(screen.getByRole("button", { name: "食(30)" }))

    fireEvent.click(screen.getByTestId("tab-new"))
    expectTouchTarget(screen.getByLabelText("数量を減らす"))
    expectTouchTarget(screen.getByLabelText("数量を増やす"))
    expectTouchTarget(screen.getByRole("button", { name: "食" }))

    fireEvent.change(screen.getByPlaceholderText("例: 牛乳"), { target: { value: "牛乳" } })
    fireEvent.click(screen.getByRole("button", { name: "リストに追加" }))
    expectTouchTarget(screen.getByRole("button", { name: /」を外す$/ }))
  })
})
