import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"

vi.mock("../BottomNav", () => ({ BottomNav: () => <nav data-testid="bottom-nav" /> }))
import { AppLayout } from "../AppLayout"

afterEach(cleanup)

// 下のナビの高さ（下の safe-area を含む）に合わせる（#295）
const NAV = "pb-[var(--bottom-nav-h)]"
const NAV_FAB = "pb-[calc(var(--bottom-nav-h)+5rem)]"

const cases: [boolean | undefined, boolean | undefined, string][] = [
  [undefined, undefined, NAV],
  [true, false, NAV],
  [true, true, NAV_FAB],
  [false, true, "pb-24"],
  [false, false, ""],
  [undefined, true, NAV_FAB],
  [false, undefined, ""],
]

describe("AppLayout: showBottomNav と hasFab の組み合わせ (#258)", () => {
  it.each(cases)("showBottomNav=%s hasFab=%s のとき、余白の class は %j だけ", (nav, fab, cls) => {
    render(
      <AppLayout showBottomNav={nav} hasFab={fab}>
        本文
      </AppLayout>
    )
    // フェードイン（#295）とフォーカスの枠のクラスを除いた、余白の class だけを比べる
    const others = ["animate-app-fade-in", "focus:outline-none"]
    const padding = [...screen.getByRole("main").classList].filter((c) => !others.includes(c))
    expect(padding.join(" ")).toBe(cls)
    expect(!!screen.queryByTestId("bottom-nav")).toBe(nav !== false)
  })
})
