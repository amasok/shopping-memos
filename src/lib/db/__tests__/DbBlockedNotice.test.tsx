import { act, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({ blocked: false, listeners: new Set<() => void>() }))

vi.mock("../versionEvents", () => ({
  attachVersionHandlers: () => {},
  isDbBlocked: () => state.blocked,
  subscribeDbBlocked: (listener: () => void) => {
    state.listeners.add(listener)
    return () => state.listeners.delete(listener)
  },
}))

import { DbBlockedNotice } from "../provider"

function setBlocked(value: boolean) {
  state.blocked = value
  act(() => state.listeners.forEach((l) => l()))
}

describe("DbBlockedNotice", () => {
  beforeEach(() => {
    state.blocked = false
  })

  it("端末の DB を開けない間だけ、ほかのタブとアプリを閉じて開き直す案内を出す", () => {
    render(<DbBlockedNotice />)
    expect(screen.queryByTestId("db-blocked-notice")).toBeNull()

    setBlocked(true)
    expect(screen.getByRole("alert").textContent).toBe(
      "データを読み込めません。ほかのタブとホーム画面のアプリを全部閉じて、開き直してください。"
    )

    setBlocked(false)
    expect(screen.queryByTestId("db-blocked-notice")).toBeNull()
  })
})

describe("DbBlockedNotice の位置（#295）", () => {
  it("画面の上の DB の知らせはステータスバーの下に出る", () => {
    state.blocked = true
    render(<DbBlockedNotice />)
    const notice = screen.getByTestId("db-blocked-notice")
    expect(notice).toHaveClass("top-[env(safe-area-inset-top)]")
    expect(notice).not.toHaveClass("top-0")
  })
})
