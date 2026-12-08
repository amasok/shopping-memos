import { act, fireEvent, render, screen } from "@testing-library/react"
import { useEffect } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TOAST_DURATION_MS, ToastProvider, useToast, type ShowToastOptions } from "../ToastContext"

let api: ReturnType<typeof useToast>

function Capture() {
  const toast = useToast()
  useEffect(() => {
    api = toast
  }, [toast])
  return null
}

function renderProvider() {
  return render(
    <ToastProvider>
      <Capture />
    </ToastProvider>
  )
}

function show(options: ShowToastOptions) {
  act(() => api.showToast(options))
}

describe("ToastProvider", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("失敗の知らせは role=alert で出る", () => {
    renderProvider()
    act(() => api.showError("保存できませんでした"))
    expect(screen.getByRole("alert")).toHaveTextContent("保存できませんでした。もう一度お試しください")
    // 包む要素ではなく、見えている知らせそのものが alert（E2E の見える判定のため）
    expect(screen.getByRole("alert")).toBe(screen.getByTestId("toast"))
    expect(screen.getByRole("status")).toBeEmptyDOMElement()
  })

  it("失敗でない知らせは role=status で出る", () => {
    renderProvider()
    show({ message: "商品を削除しました" })
    expect(screen.getByRole("status")).toHaveTextContent("商品を削除しました")
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("知らせがないときも status の live region が置いてある", () => {
    renderProvider()
    const region = screen.getByRole("status")
    expect(region).toHaveAttribute("aria-live", "polite")
    expect(region).toBeEmptyDOMElement()
    show({ message: "「牛乳」をリストから外しました" })
    // 同じ要素の中に文言が入る（差し替えない）
    expect(screen.getByRole("status")).toBe(region)
    expect(region).toHaveTextContent("「牛乳」をリストから外しました")
    act(() => {
      vi.advanceTimersByTime(TOAST_DURATION_MS)
    })
    expect(screen.getByRole("status")).toBe(region)
    expect(region).toBeEmptyDOMElement()
  })

  it("dismissToast はその ID の知らせだけを閉じる", () => {
    renderProvider()
    let first = 0
    act(() => {
      first = api.showToast({ message: "ひとつめ" })
    })
    act(() => api.dismissToast(first))
    expect(screen.queryByTestId("toast")).toBeNull()

    let second = 0
    act(() => {
      first = api.showToast({ message: "ひとつめ" })
      second = api.showToast({ message: "ふたつめ" })
    })
    expect(second).not.toBe(first)
    // 置き換わった後の知らせは、前の ID では閉じない
    act(() => api.dismissToast(first))
    expect(screen.getByTestId("toast")).toHaveTextContent("ふたつめ")
  })

  it("新しい知らせは前の知らせを置き換える", () => {
    renderProvider()
    show({ message: "ひとつめ", tone: "error" })
    show({ message: "ふたつめ", tone: "error" })
    expect(screen.getAllByTestId("toast")).toHaveLength(1)
    expect(screen.getByTestId("toast")).toHaveTextContent("ふたつめ")
  })

  it("知らせは 5 秒で消える", () => {
    renderProvider()
    show({ message: "消える知らせ", tone: "error" })
    act(() => vi.advanceTimersByTime(TOAST_DURATION_MS - 1))
    expect(screen.getByTestId("toast")).toBeInTheDocument()
    act(() => vi.advanceTimersByTime(1))
    expect(screen.queryByTestId("toast")).toBeNull()
  })

  it("置き換えた知らせは置き換えたときから 5 秒出ている", () => {
    renderProvider()
    show({ message: "ひとつめ" })
    act(() => vi.advanceTimersByTime(4000))
    show({ message: "ふたつめ" })
    act(() => vi.advanceTimersByTime(4000))
    expect(screen.getByTestId("toast")).toHaveTextContent("ふたつめ")
    act(() => vi.advanceTimersByTime(1000))
    expect(screen.queryByTestId("toast")).toBeNull()
  })

  it("閉じるのボタンで知らせが消える", () => {
    renderProvider()
    show({ message: "閉じる知らせ", tone: "error" })
    fireEvent.click(screen.getByRole("button", { name: "閉じる" }))
    expect(screen.queryByTestId("toast")).toBeNull()
  })

  it("操作のボタンを押すとその操作が 1 回だけ走り知らせが消える", () => {
    renderProvider()
    const onClick = vi.fn()
    show({ message: "削除しました", action: { label: "元に戻す", onClick } })
    const button = screen.getByRole("button", { name: "元に戻す" })
    // 描き直す前に 2 回押される（素早い二度押し）ときも 1 回だけ
    act(() => {
      button.click()
      button.click()
    })
    expect(onClick).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId("toast")).toBeNull()
  })

  it("操作を渡さない知らせにはボタンが閉じるだけ", () => {
    renderProvider()
    show({ message: "ボタンなし", tone: "error" })
    const buttons = screen.getAllByRole("button")
    expect(buttons).toHaveLength(1)
    expect(buttons[0]).toHaveAccessibleName("閉じる")
  })

  it("オフラインで失敗するとオフラインの文言を出す", () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false)
    renderProvider()
    act(() => api.showError("削除できませんでした"))
    expect(screen.getByRole("alert")).toHaveTextContent(
      "オフラインのため削除できませんでした。通信できるところでもう一度お試しください"
    )
  })

  it("Provider の外では何もしない", () => {
    render(<Capture />)
    expect(() => api.showError("保存できませんでした")).not.toThrow()
    expect(() => api.showToast({ message: "x" })).not.toThrow()
    expect(screen.queryByTestId("toast")).toBeNull()
  })
})
