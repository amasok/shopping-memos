import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import { LONG_PRESS_HINT_KEY, useLongPressHint } from "../useLongPressHint"

/** catalog「長押しのヒント」の localStorage の側（#256） */
beforeEach(() => {
  window.localStorage.clear()
})
afterEach(() => {
  vi.restoreAllMocks()
  window.localStorage.clear()
})

describe("useLongPressHint", () => {
  it("閉じたことのない端末ではヒントを出す", () => {
    const { result } = renderHook(() => useLongPressHint())
    expect(result.current.isDismissed).toBe(false)
  })

  it("閉じたヒントは開き直しても出ない", () => {
    const first = renderHook(() => useLongPressHint())
    act(() => first.result.current.dismiss())
    expect(first.result.current.isDismissed).toBe(true)
    expect(window.localStorage.getItem(LONG_PRESS_HINT_KEY)).toBe("1")
    first.unmount()

    const second = renderHook(() => useLongPressHint())
    expect(second.result.current.isDismissed).toBe(true)
  })

  it("閉じると、同じ画面のほかの読み手にも伝わる", () => {
    const a = renderHook(() => useLongPressHint())
    const b = renderHook(() => useLongPressHint())
    act(() => a.result.current.dismiss())
    expect(b.result.current.isDismissed).toBe(true)
  })

  it("localStorage が読めないときも落とさずにヒントを出す", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError")
    })
    const { result } = renderHook(() => useLongPressHint())
    expect(result.current.isDismissed).toBe(false)
  })

  it("localStorage に書けないときは、その場でだけ消す", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError")
    })
    const { result } = renderHook(() => useLongPressHint())
    act(() => result.current.dismiss())
    expect(result.current.isDismissed).toBe(true)
    expect(window.localStorage.getItem(LONG_PRESS_HINT_KEY)).toBeNull()
  })
})
