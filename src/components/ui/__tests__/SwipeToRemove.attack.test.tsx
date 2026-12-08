import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, fireEvent, act } from "@testing-library/react"
import { SwipeToRemove } from "../SwipeToDelete"

function setup() {
  const onRemove = vi.fn()
  render(<SwipeToRemove onRemove={onRemove}><div>牛乳</div></SwipeToRemove>)
  const content = screen.getByText("牛乳").parentElement as HTMLElement
  return { onRemove, content }
}
const move = (el: HTMLElement, x: number, y: number) =>
  fireEvent.touchMove(el, { touches: [{ clientX: x, clientY: y }] })
const end = (el: HTMLElement) => {
  fireEvent.touchEnd(el)
  act(() => {
    vi.advanceTimersByTime(500)
  })
}

describe("SwipeToRemove の縦横の見分け（攻撃）", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it("縦 120px・左 90px の一回の動きは外さない", () => {
    const { onRemove, content } = setup()
    fireEvent.touchStart(content, { touches: [{ clientX: 300, clientY: 200 }] })
    move(content, 210, 320)
    expect(content.style.transform).toBe("translateX(0px)")
    end(content)
    expect(onRemove).not.toHaveBeenCalled()
  })

  it("縦と横がちょうど同じ量のときは縦として扱う", () => {
    const { onRemove, content } = setup()
    fireEvent.touchStart(content, { touches: [{ clientX: 300, clientY: 200 }] })
    move(content, 200, 300)
    end(content)
    expect(onRemove).not.toHaveBeenCalled()
  })

  it("縦に決まったあと、指を横に大きく動かしても離すまで外さない", () => {
    const { onRemove, content } = setup()
    fireEvent.touchStart(content, { touches: [{ clientX: 300, clientY: 200 }] })
    move(content, 298, 240)
    move(content, 100, 240)
    expect(content.style.transform).toBe("translateX(0px)")
    end(content)
    expect(onRemove).not.toHaveBeenCalled()
  })

  it("横に決まったあとに縦へ大きく動いたら、縦のスクロールとして外さない（仕様: 縦の量が横の量以上なら離すまで縦）", () => {
    const { onRemove, content } = setup()
    fireEvent.touchStart(content, { touches: [{ clientX: 300, clientY: 200 }] })
    move(content, 285, 202)
    move(content, 210, 320)
    end(content)
    expect(onRemove).not.toHaveBeenCalled()
  })

  it("縦に決まったあとに指を離すと、次のスワイプは新しく向きを決める", () => {
    const { onRemove, content } = setup()
    fireEvent.touchStart(content, { touches: [{ clientX: 300, clientY: 200 }] })
    move(content, 300, 300)
    end(content)
    fireEvent.touchStart(content, { touches: [{ clientX: 300, clientY: 200 }] })
    move(content, 200, 205)
    end(content)
    expect(onRemove).toHaveBeenCalledTimes(1)
  })

  it("touchcancel のあとに touchend が来ても外さない", () => {
    const { onRemove, content } = setup()
    fireEvent.touchStart(content, { touches: [{ clientX: 300, clientY: 200 }] })
    move(content, 150, 200)
    fireEvent.touchCancel(content)
    end(content)
    expect(onRemove).not.toHaveBeenCalled()
  })

  it("clientY が無いタッチ（古いテスト・一部の環境）でも横スワイプで外せる", () => {
    const { onRemove, content } = setup()
    fireEvent.touchStart(content, { touches: [{ clientX: 300 }] })
    move(content, 150, undefined as unknown as number)
    end(content)
    expect(onRemove).toHaveBeenCalledTimes(1)
  })
})
