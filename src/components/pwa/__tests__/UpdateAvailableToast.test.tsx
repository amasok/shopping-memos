import { describe, it, expect, vi } from "vitest"
import { render, screen, fireEvent } from "@testing-library/react"
import { UpdateAvailableToast } from "../UpdateAvailableToast"

describe("UpdateAvailableToast", () => {
  it("メッセージを表示し、［更新］で onUpdate を呼ぶ", () => {
    const onUpdate = vi.fn()
    render(<UpdateAvailableToast onUpdate={onUpdate} />)
    expect(screen.getByText("新しいバージョンがあります")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "更新" }))
    expect(onUpdate).toHaveBeenCalledTimes(1)
  })
})

describe("UpdateAvailableToast の位置（#295）", () => {
  it("下のナビの上の知らせは下のナビに重ならない", () => {
    render(<UpdateAvailableToast onUpdate={() => {}} />)
    const toast = screen.getByText("新しいバージョンがあります").closest(".fixed")!
    expect(toast).toHaveClass("bottom-[calc(var(--bottom-nav-h)+1rem)]")
    // シート（z-50）の文を隠さない
    expect(toast).toHaveClass("z-40")
    expect(toast).not.toHaveClass("z-50")
    expect(toast).not.toHaveClass("bottom-20")
  })
})
