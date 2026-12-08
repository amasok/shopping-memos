import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { useLongPress, type LongPressOptions } from "../useLongPress"

/** catalog「商品の長押しの判定」（#256） */
function Target({ onLongPress, onClick, options }: { onLongPress: () => void; onClick: () => void; options?: LongPressOptions }) {
  const handlers = useLongPress(onLongPress, options)
  return (
    <button type="button" data-testid="target" onClick={onClick} {...handlers}>
      商品
    </button>
  )
}

let onLongPress: ReturnType<typeof vi.fn<() => void>>
let onClick: ReturnType<typeof vi.fn<() => void>>

function setup(options?: LongPressOptions) {
  render(<Target onLongPress={onLongPress} onClick={onClick} options={options} />)
  return screen.getByTestId("target")
}

const touch = { pointerType: "touch", button: 0, clientX: 100, clientY: 100 }
const mouse = { pointerType: "mouse", button: 0, clientX: 100, clientY: 100 }

beforeEach(() => {
  vi.useFakeTimers()
  onLongPress = vi.fn()
  onClick = vi.fn()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("useLongPress", () => {
  it("500ms 押し続けると長押しになる", () => {
    const el = setup()
    fireEvent.pointerDown(el, touch)
    act(() => vi.advanceTimersByTime(499))
    expect(onLongPress).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(1))
    expect(onLongPress).toHaveBeenCalledTimes(1)
  })

  it("マウスでも長押しできる", () => {
    const el = setup()
    fireEvent.pointerDown(el, mouse)
    act(() => vi.advanceTimersByTime(500))
    expect(onLongPress).toHaveBeenCalledTimes(1)
  })

  it("マウスの主ボタン以外では長押しにならない", () => {
    const el = setup()
    fireEvent.pointerDown(el, { ...mouse, button: 2 })
    act(() => vi.advanceTimersByTime(1000))
    expect(onLongPress).not.toHaveBeenCalled()
  })

  it("押したまま指が 10px を超えて動くと長押しを取り消す", () => {
    const el = setup()
    fireEvent.pointerDown(el, touch)
    act(() => vi.advanceTimersByTime(200))
    fireEvent.pointerMove(el, { ...touch, clientX: 108, clientY: 108 })
    act(() => vi.advanceTimersByTime(1000))
    expect(onLongPress).not.toHaveBeenCalled()
  })

  it("10px 以内の動きでは取り消さない", () => {
    const el = setup()
    fireEvent.pointerDown(el, touch)
    fireEvent.pointerMove(el, { ...touch, clientX: 106, clientY: 108 })
    act(() => vi.advanceTimersByTime(500))
    expect(onLongPress).toHaveBeenCalledTimes(1)
  })

  it("pointercancel（スクロール）で取り消す", () => {
    const el = setup()
    fireEvent.pointerDown(el, touch)
    fireEvent.pointerCancel(el, touch)
    act(() => vi.advanceTimersByTime(1000))
    expect(onLongPress).not.toHaveBeenCalled()
  })

  it("500ms より前に離すと長押しにならずタップになる", () => {
    const el = setup()
    fireEvent.pointerDown(el, touch)
    act(() => vi.advanceTimersByTime(300))
    fireEvent.pointerUp(el, touch)
    fireEvent.click(el)
    act(() => vi.advanceTimersByTime(1000))
    expect(onLongPress).not.toHaveBeenCalled()
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it("長押しのあとに離しても click は起きない", () => {
    const el = setup()
    fireEvent.pointerDown(el, touch)
    act(() => vi.advanceTimersByTime(500))
    fireEvent.pointerUp(el, touch)
    fireEvent.click(el)
    expect(onLongPress).toHaveBeenCalledTimes(1)
    expect(onClick).not.toHaveBeenCalled()
    // 次のタップは今どおり届く
    fireEvent.pointerDown(el, touch)
    fireEvent.pointerUp(el, touch)
    fireEvent.click(el)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it("タッチで離したあとに pointerleave が来ても、続く click は無視する", () => {
    const el = setup()
    fireEvent.pointerDown(el, touch)
    act(() => vi.advanceTimersByTime(500))
    fireEvent.pointerUp(el, touch)
    fireEvent.pointerLeave(el, touch)
    fireEvent.click(el)
    expect(onClick).not.toHaveBeenCalled()
  })

  it("長押しのあと click が来なくても、次の押下で印を消す", () => {
    const el = setup()
    fireEvent.pointerDown(el, touch)
    act(() => vi.advanceTimersByTime(500))
    fireEvent.pointerCancel(el, touch)
    fireEvent.pointerDown(el, touch)
    fireEvent.pointerUp(el, touch)
    fireEvent.click(el)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it("押している間と長押しの直後は contextmenu を出さない", () => {
    const el = setup()
    fireEvent.pointerDown(el, touch)
    expect(fireEvent.contextMenu(el)).toBe(false)
    act(() => vi.advanceTimersByTime(500))
    expect(fireEvent.contextMenu(el)).toBe(false)
  })

  it("押していないときの contextmenu はそのまま", () => {
    const el = setup()
    expect(fireEvent.contextMenu(el)).toBe(true)
  })

  it("enabled が false なら長押しにならず、click は届く", () => {
    const el = setup({ enabled: false })
    fireEvent.pointerDown(el, touch)
    act(() => vi.advanceTimersByTime(1000))
    fireEvent.click(el)
    expect(onLongPress).not.toHaveBeenCalled()
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it("外れたらタイマーを止める", () => {
    const el = setup()
    fireEvent.pointerDown(el, touch)
    cleanup()
    act(() => vi.advanceTimersByTime(1000))
    expect(onLongPress).not.toHaveBeenCalled()
  })
})
