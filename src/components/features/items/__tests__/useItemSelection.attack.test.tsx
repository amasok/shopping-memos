import { describe, expect, it } from "vitest"
import { act, renderHook } from "@testing-library/react"
import { useItemSelection } from "../useItemSelection"

/** 壊しにいく側: 選ぶ状態の絞り込み・グループ変更・処理中（#256） */
type Props = { visibleIds: string[]; scopeKey: string; frozen?: boolean }
const setup = (initial: Props) => renderHook((props: Props) => useItemSelection(props), { initialProps: initial })

describe("useItemSelection（壊しにいく側）", () => {
  it("処理中に一覧から消えた商品は、処理が終わって frozen が外れた時点で外れる", () => {
    const { result, rerender } = setup({ visibleIds: ["a", "b"], scopeKey: "p" })
    act(() => result.current.toggle("a"))
    act(() => result.current.toggle("b"))
    rerender({ visibleIds: ["a"], scopeKey: "p", frozen: true })
    expect(result.current.selectedIds).toEqual(["a", "b"])
    rerender({ visibleIds: ["a"], scopeKey: "p", frozen: false })
    expect(result.current.selectedIds).toEqual(["a"])
  })

  it("処理中でもスコープが変わったらすべて外す", () => {
    const { result, rerender } = setup({ visibleIds: ["a"], scopeKey: "p" })
    act(() => result.current.toggle("a"))
    rerender({ visibleIds: ["a"], scopeKey: "g", frozen: true })
    expect(result.current.isSelecting).toBe(false)
  })

  it("一覧がすべて空になったら選んだ商品も空になり、選ぶモードを抜ける", () => {
    const { result, rerender } = setup({ visibleIds: ["a", "b"], scopeKey: "p" })
    act(() => result.current.toggle("a"))
    rerender({ visibleIds: [], scopeKey: "p" })
    expect(result.current.isSelecting).toBe(false)
  })

  it("一覧の並びだけが変わっても、選んだ商品とその順は変わらない", () => {
    const { result, rerender } = setup({ visibleIds: ["a", "b", "c"], scopeKey: "p" })
    act(() => result.current.toggle("c"))
    act(() => result.current.toggle("a"))
    rerender({ visibleIds: ["c", "b", "a"], scopeKey: "p" })
    expect(result.current.selectedIds).toEqual(["c", "a"])
  })

  it("同じ商品を続けて 2 回 toggle すると、重ならずに外れる", () => {
    const { result } = setup({ visibleIds: ["a"], scopeKey: "p" })
    act(() => {
      result.current.toggle("a")
      result.current.toggle("a")
    })
    expect(result.current.selectedIds).toEqual([])
  })

  it("同じ更新の中で別々の商品を続けて toggle しても、取りこぼさない", () => {
    const { result } = setup({ visibleIds: ["a", "b", "c"], scopeKey: "p" })
    act(() => {
      result.current.toggle("a")
      result.current.toggle("b")
      result.current.toggle("c")
    })
    expect(result.current.selectedIds).toEqual(["a", "b", "c"])
  })

  it("絞り込みで外れた商品を再び toggle で選び直せる", () => {
    const { result, rerender } = setup({ visibleIds: ["a", "b"], scopeKey: "p" })
    act(() => result.current.toggle("a"))
    act(() => result.current.toggle("b"))
    rerender({ visibleIds: ["a"], scopeKey: "p" })
    rerender({ visibleIds: ["a", "b"], scopeKey: "p" })
    act(() => result.current.toggle("b"))
    expect(result.current.selectedIds).toEqual(["a", "b"])
  })

  it("絞り込みとグループ変更が同時に起きても、選んだ商品は残らない", () => {
    const { result, rerender } = setup({ visibleIds: ["a", "b"], scopeKey: "p" })
    act(() => result.current.toggle("a"))
    rerender({ visibleIds: ["a"], scopeKey: "g" })
    expect(result.current.selectedIds).toEqual([])
    rerender({ visibleIds: ["a", "b"], scopeKey: "p" })
    expect(result.current.selectedIds).toEqual([])
  })

  it("一覧の件数は同じでも中身が入れ替わったら（絞り込みの切り替え）、消えた商品を外す", () => {
    const { result, rerender } = setup({ visibleIds: ["a", "b"], scopeKey: "p" })
    act(() => result.current.toggle("a"))
    act(() => result.current.toggle("b"))
    rerender({ visibleIds: ["a", "c"], scopeKey: "p" })
    expect(result.current.selectedIds).toEqual(["a"])
  })

  it("選んでいないときの clear は何も壊さない", () => {
    const { result } = setup({ visibleIds: ["a"], scopeKey: "p" })
    act(() => result.current.clear())
    expect(result.current.selectedIds).toEqual([])
    expect(result.current.isSelected("a")).toBe(false)
  })
})
