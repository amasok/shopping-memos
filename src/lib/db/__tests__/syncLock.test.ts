import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { FakeLocks } from "@/test/fakeLocks"
import { requestLockWithin, SyncLockTimeoutError, syncLockName, withSyncLock } from "../syncLock"

/** 同期のロックを期限まで待つ（#354 の D3） */
const NAME = "lock"

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
})
afterEach(() => {
  vi.useRealTimers()
})

describe("requestLockWithin", () => {
  it("期限までに取れなければ SyncLockTimeoutError にし、後でロックが空いても処理を始めない", async () => {
    const locks = new FakeLocks()
    const release = locks.hold(NAME)
    const work = vi.fn(async () => {})
    const settled = vi.fn()
    const waiting = requestLockWithin(NAME, 100, work, locks).catch(settled)

    await vi.advanceTimersByTimeAsync(99)
    expect(settled).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await waiting
    expect(settled).toHaveBeenCalledWith(expect.any(SyncLockTimeoutError))

    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(work).not.toHaveBeenCalled()
    // ロックを奪わない（steal を付けない）
    expect(locks.requests.map((r) => Object.keys(r.options))).toEqual([["signal"]])
  })

  it("abort が間に合わずに期限の後で呼ばれても、処理を始めない", async () => {
    let grant!: () => Promise<void>
    const locks = {
      request: (_name: string, _options: object, callback: (lock: unknown) => Promise<void>) =>
        new Promise<void>((resolve) => {
          grant = () => callback({}).then(resolve)
        }),
    }
    const work = vi.fn(async () => {})
    const waiting = expect(requestLockWithin(NAME, 100, work, locks)).rejects.toBeInstanceOf(SyncLockTimeoutError)
    await vi.advanceTimersByTimeAsync(100)
    await waiting
    await grant()
    expect(work).not.toHaveBeenCalled()
  })

  it("取った後の処理は、期限を過ぎても打ち切らない", async () => {
    const locks = new FakeLocks()
    let finish!: () => void
    const settled = vi.fn()
    const done = requestLockWithin(NAME, 100, () => new Promise<void>((resolve) => (finish = resolve)), locks).then(settled)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(settled).not.toHaveBeenCalled()
    expect(locks.requests[0].options.signal!.aborted).toBe(false)
    finish()
    await done
    expect(settled).toHaveBeenCalled()
  })

  it("中の処理の失敗は、そのまま返す", async () => {
    const work = () => Promise.reject(new Error("work"))
    await expect(requestLockWithin(NAME, 100, work, new FakeLocks())).rejects.toThrow("work")
    await expect(requestLockWithin(NAME, 100, work, null)).rejects.toThrow("work")
  })
})

describe("withSyncLock", () => {
  it("期限を付けずに待ち、処理の結果を返す", async () => {
    const locks = new FakeLocks()
    const release = locks.hold(syncLockName("u"))
    const result = withSyncLock("u", async () => 3, locks)
    await vi.advanceTimersByTimeAsync(60_000)
    release()
    expect(await result).toBe(3)
    expect(locks.requests).toEqual([{ name: syncLockName("u"), options: {} }])
  })
})
