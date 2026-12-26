import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"

/**
 * 右下の追加ボタン (FAB) の分の下の余白 (#258)。
 * FAB のある画面で、一番下の項目やボタンが FAB に隠れないこと。
 * 実際に重ならないことは E2E (e2e/fab-overlap.spec.ts) で確かめる
 */
vi.mock("../BottomNav", () => ({ BottomNav: () => <nav data-testid="bottom-nav" /> }))

import { AppLayout } from "../AppLayout"

afterEach(cleanup)

function mainOf(ui: React.ReactElement) {
  render(ui)
  return screen.getByRole("main")
}

describe("AppLayout の下の余白", () => {
  it("下のナビと FAB がある画面では、下のナビの高さ（safe-area を含む）に FAB の分を足した余白を付ける（#295）", () => {
    const main = mainOf(<AppLayout hasFab>本文</AppLayout>)
    expect(main).toHaveClass("pb-[calc(var(--bottom-nav-h)+5rem)]")
    expect(main).not.toHaveClass("pb-36")
  })

  it("下のナビが無く FAB がある画面では、FAB の上端 (80px) より広い pb-24 を付ける", () => {
    const main = mainOf(
      <AppLayout showBottomNav={false} hasFab>
        本文
      </AppLayout>
    )
    expect(main).toHaveClass("pb-24")
    expect(screen.queryByTestId("bottom-nav")).toBeNull()
  })

  it("FAB の無い画面では、下のナビの高さ（safe-area を含む）の分だけ空ける（#295）", () => {
    const main = mainOf(<AppLayout>本文</AppLayout>)
    expect(main).toHaveClass("pb-[var(--bottom-nav-h)]")
    expect(main).not.toHaveClass("pb-16")
  })

  it("下のナビも FAB も無い画面では、下の余白を付けない", () => {
    const main = mainOf(<AppLayout showBottomNav={false}>本文</AppLayout>)
    // フェードイン（#295）とフォーカスの枠のクラスのほかに class を付けない
    expect([...main.classList]).toEqual(["animate-app-fade-in", "focus:outline-none"])
  })

  it("本文は、Tab では止まらず、シートを閉じたときにフォーカスを受けられる", () => {
    const main = mainOf(<AppLayout>本文</AppLayout>)
    expect(main).toHaveAttribute("tabindex", "-1")
  })

  it("下に固定したバーと FAB がある画面では、FAB の上端 (112px + 56px + safe area) より広い余白を付ける（#262）", () => {
    const main = mainOf(
      <AppLayout showBottomNav={false} hasFab hasBottomBar>
        本文
      </AppLayout>
    )
    expect(main).toHaveClass("pb-[calc(12rem+env(safe-area-inset-bottom))]")
    expect(main).not.toHaveClass("pb-24")
  })

  it("下に固定したバーだけの画面では、バーの分の余白を付ける", () => {
    const main = mainOf(
      <AppLayout showBottomNav={false} hasBottomBar>
        本文
      </AppLayout>
    )
    expect(main).toHaveClass("pb-[calc(7rem+env(safe-area-inset-bottom))]")
  })

  it("hasBottomBar が false なら今までと同じ余白", () => {
    const main = mainOf(
      <AppLayout showBottomNav={false} hasFab hasBottomBar={false}>
        本文
      </AppLayout>
    )
    expect(main).toHaveClass("pb-24")
  })
})

describe("AppLayout の画面の高さ（#295）", () => {
  it("画面の高さは dvh で決める", () => {
    const { container } = render(<AppLayout>本文</AppLayout>)
    const outer = container.firstElementChild!
    expect(outer).toHaveClass("min-h-dvh")
    expect(outer).not.toHaveClass("min-h-screen")
  })
})

describe("AppLayout のフェードイン（#295）", () => {
  it("画面の中身はフェードインする", () => {
    const main = mainOf(<AppLayout>本文</AppLayout>)
    expect(main).toHaveClass("animate-app-fade-in")
  })

  it("ヘッダーと下のナビは動かさない（中身だけ）", () => {
    // globals.css でフェードインを当てるセレクタ（globals-css.test.ts で同じものを確かめる）
    const FADE_SELECTOR = ".animate-app-fade-in > :not(header)"
    render(
      <AppLayout>
        <header data-testid="header">見出し</header>
        <div data-testid="content">本文</div>
      </AppLayout>
    )
    const header = screen.getByTestId("header")
    const nav = screen.getByTestId("bottom-nav")
    expect(screen.getByTestId("content").matches(FADE_SELECTOR)).toBe(true)
    // ヘッダー・下のナビとその祖先には、フェードインが当たらない
    for (const el of [header, nav]) {
      for (let cur: Element | null = el; cur; cur = cur.parentElement) {
        expect(cur.matches(FADE_SELECTOR)).toBe(false)
      }
    }
  })
})
