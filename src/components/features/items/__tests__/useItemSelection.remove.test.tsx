import { describe, expect, it } from "vitest"
import { act, renderHook } from "@testing-library/react"
import { useItemSelection } from "../useItemSelection"

/** 足せた商品を選んだ状態から外す（#293。shopping「リストへの追加の途中の失敗と追加先のシートを閉じる操作」） */
type Props = { visibleIds: string[]; scopeKey: string; frozen?: boolean }
const setup = (initial: Props) => renderHook((props: Props) => useItemSelection(props), { initialProps: initial })

describe("useItemSelection.remove", () => {
  it("指定した ID だけを外し、残りは選んだ順のまま残す", () => {
    const { result } = setup({ visibleIds: ["a", "b", "c"], scopeKey: "p" })
    act(() => result.current.toggle("a"))
    act(() => result.current.toggle("b"))
    act(() => result.current.toggle("c"))
    act(() => result.current.remove(["a"]))
    expect(result.current.selectedIds).toEqual(["b", "c"])
    expect(result.current.isSelecting).toBe(true)
  })

  it("処理中（frozen）でも外せる", () => {
    const { result, rerender } = setup({ visibleIds: ["a", "b"], scopeKey: "p" })
    act(() => result.current.toggle("a"))
    act(() => result.current.toggle("b"))
    rerender({ visibleIds: ["a", "b"], scopeKey: "p", frozen: true })
    act(() => result.current.remove(["b"]))
    expect(result.current.selectedIds).toEqual(["a"])
  })

  it("すべて外すと選ぶモードを抜ける。空や選んでいない ID を渡しても変わらない", () => {
    const { result } = setup({ visibleIds: ["a", "b"], scopeKey: "p" })
    act(() => result.current.toggle("a"))
    act(() => result.current.remove([]))
    act(() => result.current.remove(["z"]))
    expect(result.current.selectedIds).toEqual(["a"])
    act(() => result.current.remove(["a"]))
    expect(result.current.isSelecting).toBe(false)
  })
})
