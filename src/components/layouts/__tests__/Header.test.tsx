import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"

const push = vi.fn()
const back = vi.fn()
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, back }),
}))

// オフラインの知らせは ConnectionBanner.test.tsx で確かめる（ここではコンテキストを要らなくする）
vi.mock("@/components/features/sync/ConnectionBanner", () => ({ ConnectionBanner: () => null }))
// 退会の知らせの中身は AccountDeletionBanner.test.tsx で確かめる
vi.mock("@/components/features/account/AccountDeletionBanner", () => ({ AccountDeletionBanner: () => <p>退会の知らせ</p> }))
vi.mock("@/components/features/notifications/NotificationBell", () => ({
  NotificationBell: () => <a href="/notifications">お知らせ</a>,
}))

import { Header } from "../Header"

afterEach(() => {
  cleanup()
  push.mockClear()
  back.mockClear()
})

/**
 * ヘッダーの 2 つの形・色・safe-area・押したときの反応（#295）
 */
describe("Header", () => {
  it("ヘッダーは上の safe-area の分だけ内側に余白を持つ", () => {
    const { container } = render(<Header title="買いたいもの" />)
    const header = container.querySelector("header")!
    expect(header.className).toMatch(/pt-\[env\(safe-area-inset-top\)\]/)
    expect(header).toHaveClass("sticky", "top-0")
  })

  it.each([false, true])("退会の申し込みの知らせを、どちらの形でもヘッダーの中に出す（#360。戻るボタン: %s）", (showBackButton) => {
    const { container } = render(<Header title="買いたいもの" showBackButton={showBackButton} />)
    expect(container.querySelector("header")).toHaveTextContent("退会の知らせ")
  })

  it("ヘッダーはテーマの色で文字は白", () => {
    const { container } = render(<Header title="買いたいもの" />)
    const header = container.querySelector("header")!
    expect(header).toHaveClass("bg-[var(--theme-bar)]")
    expect(header.className).not.toMatch(/(^|\s)border-b(\s|$)/)
    expect(header.className).not.toMatch(/bg-white(\s|$)/)
    const h1 = screen.getByRole("heading", { level: 1, name: "買いたいもの" })
    expect(h1).toHaveClass("text-white")
  })

  it("タブの画面のヘッダーは見出しが左で大きく戻るボタンがない", () => {
    render(<Header title="買いたいもの" />)
    const h1 = screen.getByRole("heading", { level: 1, name: "買いたいもの" })
    expect(h1).toHaveClass("text-xl", "font-bold")
    expect(h1).not.toHaveClass("text-center")
    expect(screen.queryByRole("button", { name: "戻る" })).toBeNull()
    expect(screen.queryByRole("link", { name: "戻る" })).toBeNull()
  })

  // 中身（件数・ログイン中だけ出ること）は features/notifications の screens.test.tsx で確かめる
  it("お知らせのベルは、タブの画面の右端にだけ出す（#376）", () => {
    const { container, rerender } = render(<Header title="設定" />)
    const bar = () => container.querySelector("header > div")!
    expect(bar().lastElementChild).toBe(screen.getByRole("link", { name: "お知らせ" }))
    rerender(<Header title="買いたいもの" rightAction={<button type="button">更新</button>} />)
    expect(bar().lastElementChild!.lastElementChild).toBe(screen.getByRole("link", { name: "お知らせ" }))
    rerender(<Header title="タグ管理" showBackButton rightAction={<button type="button">編集</button>} />)
    expect(screen.queryByRole("link", { name: "お知らせ" })).toBeNull()
  })

  it("タブの画面でも右の操作を出せる", () => {
    render(<Header title="買いたいもの" rightAction={<button type="button">追加</button>} />)
    expect(screen.getByRole("button", { name: "追加" })).toBeInTheDocument()
  })

  it("下の画面のヘッダーは戻るボタンが左で見出しが中央", () => {
    render(<Header title="タグ管理" showBackButton backHref="/settings" />)
    const back = screen.getByRole("link", { name: "戻る" })
    expect(back).toHaveAttribute("href", "/settings")
    expect(back).toHaveClass("h-11", "w-11")
    const h1 = screen.getByRole("heading", { level: 1, name: "タグ管理" })
    expect(h1).toHaveClass("text-center", "truncate", "text-white")
  })

  it("下の画面で右の操作がなくても見出しの右に同じ幅の空きがある", () => {
    const { container } = render(<Header title="タグ管理" showBackButton />)
    const grid = container.querySelector("header > div")!
    expect(grid).toHaveClass("grid", "grid-cols-[1fr_auto_1fr]")
    expect(grid.children).toHaveLength(3)
    // 見出しは中央の列にある
    expect(grid.children[1]).toContainElement(screen.getByRole("heading", { level: 1 }))
  })

  it("下の画面の右の操作は右の列に置く", () => {
    const { container } = render(
      <Header title="グループ" showBackButton rightAction={<button type="button">編集</button>} />
    )
    const grid = container.querySelector("header > div")!
    expect(grid.children[2]).toContainElement(screen.getByRole("button", { name: "編集" }))
    expect(grid.children[2]).toHaveClass("justify-end")
  })

  it("ヘッダーの戻るボタンは押すと反応する", () => {
    const { unmount } = render(<Header title="タグ管理" showBackButton backHref="/settings" />)
    const link = screen.getByRole("link", { name: "戻る" })
    expect(link.className).toMatch(/active:/)
    expect(link.className).toMatch(/focus-visible:ring/)
    expect(link.className).not.toMatch(/(^|\s)focus:ring/)
    unmount()

    render(<Header title="タグ管理" showBackButton />)
    const button = screen.getByRole("button", { name: "戻る" })
    expect(button.className).toMatch(/active:/)
    expect(button.className).toMatch(/focus-visible:ring/)
    expect(button.className).not.toMatch(/(^|\s)focus:ring/)
    expect(button).toHaveClass("h-11", "w-11")
  })

  it("backHref がないときの戻るボタンは履歴を 1 つ戻る", () => {
    render(<Header title="タグ管理" showBackButton />)
    fireEvent.click(screen.getByRole("button", { name: "戻る" }))
    expect(back).toHaveBeenCalledTimes(1)
    expect(push).not.toHaveBeenCalled()
  })
})
