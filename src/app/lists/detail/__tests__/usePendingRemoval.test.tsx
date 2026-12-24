import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"

/** リストから「外す」のを待つ hook（#257・#388）。書き込みの順番と取りこぼしを、偽の時計で確かめる */
interface ShownToast {
  message: string
  action: { label: string; onClick: () => void }
}
const h = vi.hoisted(() => ({ showToast: vi.fn(), dismissToast: vi.fn(), showError: vi.fn() }))
vi.mock("@/contexts/ToastContext", () => ({ TOAST_DURATION_MS: 5000, useToast: () => h }))

import { usePendingRemoval } from "../usePendingRemoval"

const milk = { id: "milk", name: "牛乳" }
const egg = { id: "egg", name: "卵" }
const removeItem = vi.fn<(id: string) => Promise<unknown>>()
const goTo = vi.fn<(href: string) => void>()

const setup = () => renderHook(() => usePendingRemoval({ removeItem, actions: { goTo } }))
type Hook = ReturnType<typeof setup>["result"]
const remove = (result: Hook, item: typeof milk) => act(() => result.current.remove(item))
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
const lastToast = () => h.showToast.mock.lastCall![0] as ShownToast
/** 解決を手で決める書き込み */
function heldWrite() {
  let settle: { resolve: () => void; reject: (error: Error) => void } | undefined
  removeItem.mockImplementationOnce(
    () => new Promise<void>((resolve, reject) => (settle = { resolve, reject }))
  )
  return { resolve: () => act(async () => settle!.resolve()), reject: () => act(async () => settle!.reject(new Error("network"))) }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, "error").mockImplementation(() => {})
  let nextId = 0
  h.showToast.mockReset().mockImplementation(() => ++nextId)
  h.dismissToast.mockReset()
  h.showError.mockReset()
  removeItem.mockReset().mockResolvedValue(undefined)
  goTo.mockReset()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("usePendingRemoval", () => {
  it("外すとすぐ隠し、知らせが消える 5 秒後に 1 回だけ書く。書いた後も隠したままにする", async () => {
    const { result } = setup()
    remove(result, milk)
    expect([...result.current.hiddenIds]).toEqual(["milk"])
    expect(lastToast()).toMatchObject({ message: "「牛乳」をリストから外しました", action: { label: "元に戻す" } })

    await advance(4999)
    expect(removeItem).not.toHaveBeenCalled()
    await advance(1)
    expect(removeItem.mock.calls).toEqual([["milk"]])
    expect(h.dismissToast).toHaveBeenCalledWith(1)
    await advance(10_000)
    expect(removeItem).toHaveBeenCalledTimes(1)
    expect([...result.current.hiddenIds]).toEqual(["milk"])
  })

  it("元に戻すと一覧に戻し、時間が過ぎても、画面を離れても書かない", async () => {
    const { result, unmount } = setup()
    remove(result, milk)
    act(() => lastToast().action.onClick())
    expect(result.current.hiddenIds.size).toBe(0)
    await advance(10_000)
    unmount()
    expect(removeItem).not.toHaveBeenCalled()
  })

  it("書いた後と、同じ商品を外し直した後の、前の知らせの元に戻すは効かない", async () => {
    const { result } = setup()
    remove(result, milk)
    const first = lastToast()
    act(() => first.action.onClick())
    remove(result, milk)
    act(() => first.action.onClick())
    expect([...result.current.hiddenIds]).toEqual(["milk"])
    await advance(5000)
    act(() => lastToast().action.onClick())
    expect([...result.current.hiddenIds]).toEqual(["milk"])
    expect(removeItem).toHaveBeenCalledTimes(1)
  })

  it("続けて別の商品を外すと、前の分をすぐ書き、後の分は自分の 5 秒を待つ", async () => {
    const { result } = setup()
    remove(result, milk)
    await advance(3000)
    remove(result, egg)
    expect(removeItem.mock.calls).toEqual([["milk"]])
    await advance(4999)
    expect(removeItem).toHaveBeenCalledTimes(1)
    await advance(1)
    expect(removeItem.mock.calls).toEqual([["milk"], ["egg"]])
  })

  it("同じ商品を続けて外しても、知らせも書き込みも 1 回だけ", async () => {
    const { result } = setup()
    act(() => {
      result.current.remove(milk)
      result.current.remove(milk)
    })
    remove(result, milk)
    await advance(5000)
    expect(h.showToast).toHaveBeenCalledTimes(1)
    expect(removeItem).toHaveBeenCalledTimes(1)
  })

  it("runAfterRemovals は、待っている分と書き込み中の分がすべて終わってから実行する", async () => {
    const milkWrite = heldWrite()
    const eggWrite = heldWrite()
    const { result } = setup()
    remove(result, milk)
    remove(result, egg)
    const action = vi.fn(({ goTo: go }: { goTo: typeof goTo }) => go("/lists"))
    let done: Promise<void> | undefined
    act(() => {
      done = result.current.runAfterRemovals(action)
    })
    // 待たずにすぐ書き始め、知らせを閉じる
    expect(removeItem.mock.calls).toEqual([["milk"], ["egg"]])
    expect(h.dismissToast).toHaveBeenLastCalledWith(2)

    await eggWrite.resolve()
    expect(action).not.toHaveBeenCalled()
    await milkWrite.resolve()
    await done
    expect(action).toHaveBeenCalledWith({ goTo }, true)
    expect(goTo).toHaveBeenCalledWith("/lists")
    await advance(10_000)
    expect(removeItem).toHaveBeenCalledTimes(2)
  })

  it("書けなければ一覧に戻して知らせ、allRemoved を false で渡す。次の操作には失敗を持ち越さない", async () => {
    const milkWrite = heldWrite()
    const { result } = setup()
    remove(result, milk)
    remove(result, egg)
    const seen: boolean[] = []
    let done: Promise<void> | undefined
    act(() => {
      done = result.current.runAfterRemovals((_, allRemoved) => void seen.push(allRemoved))
    })
    await milkWrite.reject()
    await done
    expect(seen).toEqual([false])
    expect([...result.current.hiddenIds]).toEqual(["egg"])
    expect(h.showError.mock.calls).toEqual([["リストから外せませんでした"]])

    await act(() => result.current.runAfterRemovals((_, allRemoved) => void seen.push(allRemoved)))
    expect(seen).toEqual([false, true])
  })

  it("待っている分がなければそのまま実行し、操作の結果と失敗を呼んだ側に返す", async () => {
    const { result } = setup()
    await expect(result.current.runAfterRemovals(() => "done")).resolves.toBe("done")
    await expect(result.current.runAfterRemovals(() => Promise.reject(new Error("failed")))).rejects.toThrow("failed")
    expect(removeItem).not.toHaveBeenCalled()
  })

  it("画面を離れると、待っている分をすぐ 1 回だけ書く", async () => {
    const { result, unmount } = setup()
    remove(result, milk)
    unmount()
    expect(removeItem.mock.calls).toEqual([["milk"]])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(removeItem).toHaveBeenCalledTimes(1)
  })
})
