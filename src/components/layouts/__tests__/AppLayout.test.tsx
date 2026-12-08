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
  it("下のナビと FAB がある画面では、FAB の上端 (136px) より広い pb-36 を付ける", () => {
    const main = mainOf(<AppLayout hasFab>本文</AppLayout>)
    expect(main).toHaveClass("pb-36")
    expect(main).not.toHaveClass("pb-16")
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

  it("FAB の無い画面では、下のナビの分の pb-16 だけを付ける", () => {
    expect(mainOf(<AppLayout>本文</AppLayout>)).toHaveClass("pb-16")
  })

  it("下のナビも FAB も無い画面では、下の余白を付けない", () => {
    const main = mainOf(<AppLayout showBottomNav={false}>本文</AppLayout>)
    expect(main.className).toBe("")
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
