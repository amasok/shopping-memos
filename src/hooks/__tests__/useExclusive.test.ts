import { describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import { useExclusive } from "../useExclusive"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe("useExclusive", () => {
  it("task の結果を返し、走っている間だけ isRunning になる", async () => {
    const { result } = renderHook(() => useExclusive())
    const d = deferred<string>()
    let returned!: Promise<string | null>
    act(() => {
      returned = result.current.run(() => d.promise)
    })
    expect(result.current.isRunning).toBe(true)
    await act(async () => d.resolve("ok"))
    expect(await returned).toBe("ok")
    expect(result.current.isRunning).toBe(false)
  })

  it("描き直す前に続けて呼ばれても、2 つ目は走らせず null を返す", async () => {
    const { result } = renderHook(() => useExclusive())
    const d = deferred<string>()
    const second = vi.fn(async () => "second")
    let returned!: Promise<string | null>
    act(() => {
      void result.current.run(() => d.promise)
      returned = result.current.run(second)
    })
    expect(await returned).toBeNull()
    expect(second).not.toHaveBeenCalled()

    // 1 つ目が終われば、また走らせられる
    await act(async () => d.resolve("first"))
    await act(async () => {
      expect(await result.current.run(second)).toBe("second")
    })
  })

  it("失敗はそのまま投げ、次の task を走らせられる", async () => {
    const { result } = renderHook(() => useExclusive())
    await act(async () => {
      await expect(result.current.run(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom")
    })
    expect(result.current.isRunning).toBe(false)
    await act(async () => {
      expect(await result.current.run(async () => 1)).toBe(1)
    })
  })

  it("run は描き直しても同じ関数のまま（useCallback の依存に入れられる）", async () => {
    const { result } = renderHook(() => useExclusive())
    const before = result.current.run
    await act(async () => {
      await result.current.run(async () => undefined)
    })
    expect(result.current.run).toBe(before)
  })
})
