import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { useLongPress, type LongPressOptions } from "../useLongPress"

/** 壊しにいく側: 長押しの判定の境界・取り消し・click の取りこぼし（#256） */
function Target({ onLongPress, onClick, options }: { onLongPress: () => void; onClick: () => void; options?: LongPressOptions }) {
  const handlers = useLongPress(onLongPress, options)
  return (
    <>
      <button type="button" data-testid="target" onClick={onClick} {...handlers}>
        商品
      </button>
      <button type="button" data-testid="other" onClick={onClick}>
        ほか
      </button>
    </>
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

describe("useLongPress（壊しにいく側）", () => {
  it("動きがちょうど 10px なら取り消さず、10px を少しでも超えたら取り消す", () => {
    const el = setup()
    fireEvent.pointerDown(el, touch)
    fireEvent.pointerMove(el, { ...touch, clientX: 110 })
    act(() => vi.advanceTimersByTime(500))
    expect(onLongPress).toHaveBeenCalledTimes(1)

    onLongPress.mockClear()
    fireEvent.pointerUp(el, touch)
    fireEvent.pointerDown(el, touch)
    fireEvent.pointerMove(el, { ...touch, clientX: 110.5 })
    act(() => vi.advanceTimersByTime(500))
    expect(onLongPress).not.toHaveBeenCalled()
  })

  it("斜めの動きは距離で測る（縦横とも 8px で 11.3px になり取り消す）", () => {
    const el = setup()
    fireEvent.pointerDown(el, touch)
    fireEvent.pointerMove(el, { ...touch, clientX: 108, clientY: 108 })
    act(() => vi.advanceTimersByTime(500))
    expect(onLongPress).not.toHaveBeenCalled()
  })

  it("遠くへ動いてから元の位置に戻っても、取り消しは戻らない", () => {
    const el = setup()
    fireEvent.pointerDown(el, touch)
    fireEvent.pointerMove(el, { ...touch, clientX: 200 })
    fireEvent.pointerMove(el, touch)
    act(() => vi.advanceTimersByTime(1000))
    expect(onLongPress).not.toHaveBeenCalled()
  })

  it("右ボタン・中ボタンのマウスは長押しにならず、contextmenu も止めない", () => {
    const el = setup()
    for (const button of [1, 2]) {
      fireEvent.pointerDown(el, { ...mouse, button })
      act(() => vi.advanceTimersByTime(1000))
      expect(fireEvent.contextMenu(el)).toBe(true)
    }
    expect(onLongPress).not.toHaveBeenCalled()
  })

  it("右ボタンを押した直後は、前の長押しの印も消える（次の click を飲み込まない）", () => {
    const el = setup()
    fireEvent.pointerDown(el, touch)
    act(() => vi.advanceTimersByTime(500))
    fireEvent.pointerDown(el, { ...mouse, button: 2 })
    fireEvent.click(el)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it("pointercancel のあとにタイマーが残らず、あとから長押しが成立しない", () => {
    const el = setup()
    fireEvent.pointerDown(el, touch)
    act(() => vi.advanceTimersByTime(300))
    fireEvent.pointerCancel(el, touch)
    act(() => vi.advanceTimersByTime(5000))
    expect(onLongPress).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("pointerleave で取り消す", () => {
    const el = setup()
    fireEvent.pointerDown(el, mouse)
    fireEvent.pointerLeave(el, mouse)
    act(() => vi.advanceTimersByTime(1000))
    expect(onLongPress).not.toHaveBeenCalled()
  })

  it("指が 2 本触れて pointerdown が重なっても、長押しは 1 回だけ", () => {
    const el = setup()
    fireEvent.pointerDown(el, touch)
    act(() => vi.advanceTimersByTime(300))
    fireEvent.pointerDown(el, touch)
    act(() => vi.advanceTimersByTime(1000))
    expect(onLongPress).toHaveBeenCalledTimes(1)
  })

  it("長押しのあとの click は 1 回だけ飲み込み、2 回目の click は届く", () => {
    const el = setup()
    fireEvent.pointerDown(el, touch)
    act(() => vi.advanceTimersByTime(500))
    fireEvent.pointerUp(el, touch)
    fireEvent.click(el)
    fireEvent.click(el)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it("長押しのあとの click は、親に伝わらない（編集のシートを開く onClick が呼ばれない）", () => {
    const parentClick = vi.fn()
    render(
      <div onClick={parentClick}>
        <Target onLongPress={onLongPress} onClick={onClick} />
      </div>
    )
    const el = screen.getByTestId("target")
    fireEvent.pointerDown(el, touch)
    act(() => vi.advanceTimersByTime(500))
    fireEvent.click(el)
    expect(parentClick).not.toHaveBeenCalled()
  })

  it("長押しのあと、ほかの場所で離して click が来なくても、キーボードの click（pointerdown なし）は届く", () => {
    const el = setup()
    fireEvent.pointerDown(el, touch)
    act(() => vi.advanceTimersByTime(500))
    // 指を商品の外へ動かして離す: click は商品に来ない。そのあと Enter キーで click だけが来る
    fireEvent.pointerLeave(el, touch)
    fireEvent.click(el, { detail: 0 })
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it("マウスで長押しして、押したまま外へ出て戻って離したときの click は、飲み込む", () => {
    const el = setup()
    fireEvent.pointerDown(el, mouse)
    act(() => vi.advanceTimersByTime(500))
    fireEvent.pointerLeave(el, mouse)
    fireEvent.pointerUp(el, mouse)
    fireEvent.click(el)
    expect(onClick).not.toHaveBeenCalled()
  })

  it("enabled が長押しの最中に false になっても、成立済みの長押しは 1 回で、あとの押下は何も起こさない", () => {
    const { rerender } = render(<Target onLongPress={onLongPress} onClick={onClick} options={{ enabled: true }} />)
    const el = screen.getByTestId("target")
    fireEvent.pointerDown(el, touch)
    rerender(<Target onLongPress={onLongPress} onClick={onClick} options={{ enabled: false }} />)
    act(() => vi.advanceTimersByTime(500))
    // すでに走っているタイマーは成立してよいが、次の押下は判定しない
    onLongPress.mockClear()
    fireEvent.pointerUp(el, touch)
    fireEvent.pointerDown(el, touch)
    act(() => vi.advanceTimersByTime(1000))
    expect(onLongPress).not.toHaveBeenCalled()
  })

  it("コールバックが再描画で差し替わると、最新のものが呼ばれる", () => {
    const first = vi.fn()
    const second = vi.fn()
    const { rerender } = render(<Target onLongPress={first} onClick={onClick} />)
    const el = screen.getByTestId("target")
    fireEvent.pointerDown(el, touch)
    rerender(<Target onLongPress={second} onClick={onClick} />)
    act(() => vi.advanceTimersByTime(500))
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
  })

  it("delay を 0 にしても落ちず、押した直後（次のタイマー）に成立する", () => {
    const el = setup({ delay: 0 })
    fireEvent.pointerDown(el, touch)
    act(() => vi.advanceTimersByTime(0))
    expect(onLongPress).toHaveBeenCalledTimes(1)
  })

  it("外れた（unmount）あとにタイマーが成立しない", () => {
    const el = setup()
    fireEvent.pointerDown(el, touch)
    cleanup()
    act(() => vi.advanceTimersByTime(5000))
    expect(onLongPress).not.toHaveBeenCalled()
    expect(el.isConnected).toBe(false)
  })
})
