import { act, fireEvent, render, screen } from "@testing-library/react"
import { useEffect } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TOAST_DURATION_MS, ToastProvider, useToast } from "../ToastContext"

let api: ReturnType<typeof useToast>
function Capture() {
  const toast = useToast()
  useEffect(() => {
    api = toast
  }, [toast])
  return null
}

describe("ToastProvider (attack)", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("続けて失敗しても 1 つだけで、最後の失敗から 5 秒で消える", () => {
    render(<ToastProvider><Capture /></ToastProvider>)
    act(() => api.showError("保存できませんでした"))
    act(() => vi.advanceTimersByTime(4000))
    act(() => api.showError("保存できませんでした"))
    act(() => vi.advanceTimersByTime(4000)) // 最初から 8 秒、2 回目から 4 秒
    expect(screen.getAllByRole("alert")).toHaveLength(1)
    act(() => vi.advanceTimersByTime(1000))
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("同じ文言を 1 秒に 20 回出しても DOM に残るのは 1 つで、タイマーも 1 つだけ残る", () => {
    render(<ToastProvider><Capture /></ToastProvider>)
    for (let i = 0; i < 20; i++) act(() => api.showError("保存できませんでした"))
    expect(screen.getAllByTestId("toast")).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(1)
  })

  it("閉じたあとに古いタイマーが次の知らせを消さない", () => {
    render(<ToastProvider><Capture /></ToastProvider>)
    act(() => api.showError("ひとつめ"))
    act(() => vi.advanceTimersByTime(3000))
    fireEvent.click(screen.getByTestId("toast-close"))
    act(() => api.showError("ふたつめ"))
    act(() => vi.advanceTimersByTime(3000)) // ひとつめのタイマーなら切れている
    expect(screen.getByTestId("toast")).toHaveTextContent("ふたつめ")
  })

  it("Provider がアンマウントされたらタイマーが残らない", () => {
    const { unmount } = render(<ToastProvider><Capture /></ToastProvider>)
    act(() => api.showError("保存できませんでした"))
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("トーストを出した画面だけがアンマウントされても知らせは 5 秒残る", () => {
    function Screen() {
      const { showError } = useToast()
      useEffect(() => showError("保存できませんでした"), [showError])
      return null
    }
    function App({ on }: { on: boolean }) {
      return <ToastProvider>{on && <Screen />}</ToastProvider>
    }
    const { rerender } = render(<App on />)
    rerender(<App on={false} />)
    expect(screen.getByRole("alert")).toBeInTheDocument()
    act(() => vi.advanceTimersByTime(TOAST_DURATION_MS))
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("操作のボタンを同じ tick に二度押しても操作は 1 回だけ", () => {
    const onClick = vi.fn()
    render(<ToastProvider><Capture /></ToastProvider>)
    act(() => api.showToast({ message: "x", action: { label: "元に戻す", onClick } }))
    const btn = screen.getByTestId("toast-action")
    act(() => {
      fireEvent.click(btn)
      fireEvent.click(btn)
    })
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it("操作の中で次の知らせを出すと、その知らせは消されずに出る", () => {
    render(<ToastProvider><Capture /></ToastProvider>)
    act(() =>
      api.showToast({
        message: "x",
        action: { label: "再試行", onClick: () => api.showError("再試行も失敗しました") },
      })
    )
    fireEvent.click(screen.getByTestId("toast-action"))
    expect(screen.getByRole("alert")).toHaveTextContent("再試行も失敗しました")
  })

  it("操作のある知らせを置き換えたら、古い操作は実行できない", () => {
    const onClick = vi.fn()
    render(<ToastProvider><Capture /></ToastProvider>)
    act(() => api.showToast({ message: "a", action: { label: "A", onClick } }))
    act(() => api.showError("b"))
    expect(screen.queryByTestId("toast-action")).toBeNull()
    expect(onClick).not.toHaveBeenCalled()
  })

  it("<script> を含む知らせは文字として出て要素にならない", () => {
    render(<ToastProvider><Capture /></ToastProvider>)
    act(() => api.showToast({ message: "<img src=x onerror=alert(1)>", tone: "error" }))
    expect(screen.getByRole("alert").querySelector("img")).toBeNull()
  })

  it("onLine が undefined でもオンラインの文言になる", () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(undefined as unknown as boolean)
    render(<ToastProvider><Capture /></ToastProvider>)
    act(() => api.showError("保存できませんでした"))
    expect(screen.getByRole("alert")).toHaveTextContent("保存できませんでした。もう一度お試しください")
  })

  it("表示のたびに onLine を見直す（失敗の途中でオフラインになった場合）", () => {
    const spy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true)
    render(<ToastProvider><Capture /></ToastProvider>)
    act(() => api.showError("保存できませんでした"))
    expect(screen.getByRole("alert")).not.toHaveTextContent("オフライン")
    spy.mockReturnValue(false)
    act(() => api.showError("保存できませんでした"))
    expect(screen.getByRole("alert")).toHaveTextContent("オフラインのため")
  })
})
