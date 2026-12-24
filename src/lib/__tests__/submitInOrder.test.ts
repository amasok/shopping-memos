import { describe, expect, it, vi } from "vitest"
import { flushPromises } from "@/test/settle"
import { submitInOrder } from "../submitInOrder"

/** 1 件ずつ順に送り、失敗で止める（#293。shopping「リストへの追加の途中の失敗と追加先のシートを閉じる操作」） */
describe("submitInOrder", () => {
  it("すべて送れたら、送った順の ID を返し、失敗はない", async () => {
    const send = vi.fn().mockResolvedValue(undefined)
    const result = await submitInOrder(["a", "b", "c"], send)
    expect(send.mock.calls.map((c) => c[0])).toEqual(["a", "b", "c"])
    expect(result).toEqual({ done: ["a", "b", "c"], failed: false, error: undefined })
  })

  it("途中で失敗したらそこで止め、済んだ ID と失敗を返す", async () => {
    const boom = new Error("boom")
    const send = vi.fn(async (id: string) => {
      if (id === "b") throw boom
    })
    const result = await submitInOrder(["a", "b", "c"], send)
    expect(send.mock.calls.map((c) => c[0])).toEqual(["a", "b"])
    expect(result).toEqual({ done: ["a"], failed: true, error: boom })
  })

  it("最初で失敗したら済んだ ID は空", async () => {
    const send = vi.fn().mockRejectedValue(new Error("x"))
    const result = await submitInOrder(["a", "b"], send)
    expect(send).toHaveBeenCalledTimes(1)
    expect(result.done).toEqual([])
    expect(result.failed).toBe(true)
  })

  it("前の送信が終わるまで次を送らない", async () => {
    const order: string[] = []
    const send = async (id: string) => {
      order.push(`start ${id}`)
      // 待たずに次を送る実装なら、この間に次が始まる
      await flushPromises()
      order.push(`end ${id}`)
    }
    await submitInOrder(["a", "b"], send)
    expect(order).toEqual(["start a", "end a", "start b", "end b"])
  })

  it("空なら何も送らない", async () => {
    const send = vi.fn()
    expect(await submitInOrder([], send)).toEqual({ done: [], failed: false, error: undefined })
    expect(send).not.toHaveBeenCalled()
  })
})
