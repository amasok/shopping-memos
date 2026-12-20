import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"

const push = vi.fn()
const back = vi.fn()
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, back }) }))

// オフラインの知らせは ConnectionBanner.test.tsx で確かめる（ここではコンテキストを要らなくする）
vi.mock("@/components/features/sync/ConnectionBanner", () => ({ ConnectionBanner: () => null }))

import { Header } from "../Header"

afterEach(() => {
  cleanup()
  push.mockClear()
  back.mockClear()
})

const LONG = "とても長い見出し".repeat(30)

/**
 * Header を壊しにいく（#295）: 長い見出し・右の操作の有無・backHref の組み合わせ・悪意のある文字
 */
describe("Header（壊しにいく）", () => {
  it.each([
    ["タブ", false],
    ["下の画面", true],
  ])("%s: 長い見出しは 1 行で省略する（truncate）", (_n, showBackButton) => {
    render(<Header title={LONG} showBackButton={showBackButton} />)
    const h1 = screen.getByRole("heading", { level: 1 })
    expect(h1).toHaveTextContent(LONG)
    expect(h1).toHaveClass("truncate")
    expect(h1.className).not.toMatch(/whitespace-normal|break-/)
  })

  it("下の画面の見出しには最大幅があり、左右の列を押し出さない", () => {
    render(<Header title={LONG} showBackButton rightAction={<button type="button">とても広い右の操作</button>} />)
    expect(screen.getByRole("heading", { level: 1 }).className).toMatch(/max-w-\[/)
  })

  it("下の画面は右の操作が広くても 3 つの列のまま、見出しは中央の列", () => {
    const { container } = render(
      <Header
        title="グループ"
        showBackButton
        rightAction={
          <>
            <button type="button">一</button>
            <button type="button">二</button>
            <button type="button">三</button>
          </>
        }
      />
    )
    const grid = container.querySelector("header > div")!
    expect(grid).toHaveClass("grid-cols-[1fr_auto_1fr]")
    expect(grid.children).toHaveLength(3)
    expect(grid.children[2].querySelectorAll("button")).toHaveLength(3)
    expect(grid.children[1].tagName).toBe("H1")
  })

  it.each([null, undefined, false])("下の画面: rightAction が %s でも右の列は残る", (rightAction) => {
    const { container } = render(<Header title="x" showBackButton rightAction={rightAction} />)
    expect(container.querySelector("header > div")!.children).toHaveLength(3)
  })

  it.each([null, undefined, false])("タブ: rightAction が %s のとき右の枠を出さない", (rightAction) => {
    const { container } = render(<Header title="x" rightAction={rightAction} />)
    expect(container.querySelector("header > div")!.children).toHaveLength(1)
  })

  it("showBackButton なしなら backHref を渡しても戻るは出ない", () => {
    render(<Header title="x" backHref="/settings" />)
    expect(screen.queryByRole("link", { name: "戻る" })).toBeNull()
    expect(screen.queryByRole("button", { name: "戻る" })).toBeNull()
  })

  it("showBackButton で backHref が空文字なら履歴を戻る（push しない）", () => {
    render(<Header title="x" showBackButton backHref="" />)
    fireEvent.click(screen.getByRole("button", { name: "戻る" }))
    expect(back).toHaveBeenCalledTimes(1)
    expect(push).not.toHaveBeenCalled()
  })

  it("backHref があるときの戻るはリンクで、router.back は呼ばない", () => {
    render(<Header title="x" showBackButton backHref="/lists?tab=a&b=1" />)
    const link = screen.getByRole("link", { name: "戻る" })
    expect(link).toHaveAttribute("href", "/lists?tab=a&b=1")
    expect(link.tagName).toBe("A")
    expect(back).not.toHaveBeenCalled()
  })

  it("見出しの HTML は文字として出る（要素にならない）", () => {
    const { container } = render(<Header title={'<img src=x onerror="alert(1)">'} showBackButton />)
    expect(container.querySelector("img")).toBeNull()
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent('<img src=x onerror="alert(1)">')
  })

  it("空の見出しでも h1 と戻るは出る", () => {
    render(<Header title="" showBackButton />)
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("")
    expect(screen.getByRole("button", { name: "戻る" })).toBeInTheDocument()
  })

  it("どの形でも h1 は 1 つだけ", () => {
    render(<Header title="a" showBackButton rightAction={<span>r</span>} />)
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1)
  })
})
