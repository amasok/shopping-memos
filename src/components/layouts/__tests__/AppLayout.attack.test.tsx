import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"

vi.mock("../BottomNav", () => ({ BottomNav: () => <nav data-testid="bottom-nav" /> }))
import { AppLayout } from "../AppLayout"

afterEach(cleanup)

const cases: [boolean | undefined, boolean | undefined, string][] = [
  [undefined, undefined, "pb-16"],
  [true, false, "pb-16"],
  [true, true, "pb-36"],
  [false, true, "pb-24"],
  [false, false, ""],
  [undefined, true, "pb-36"],
  [false, undefined, ""],
]

describe("AppLayout: showBottomNav と hasFab の組み合わせ (#258)", () => {
  it.each(cases)("showBottomNav=%s hasFab=%s のとき、余白の class は %j だけ", (nav, fab, cls) => {
    render(
      <AppLayout showBottomNav={nav} hasFab={fab}>
        本文
      </AppLayout>
    )
    expect(screen.getByRole("main").className).toBe(cls)
    expect(!!screen.queryByTestId("bottom-nav")).toBe(nav !== false)
  })
})
