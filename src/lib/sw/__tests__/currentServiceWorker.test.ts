// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { replaceOldServiceWorker } from "../currentServiceWorker"
import { SKIP_WAITING_MESSAGE, USER_DB_VERSION, USER_DB_VERSION_MESSAGE } from "../version"

/** 前の版の Service Worker が動いている間は、ユーザー DB を開かない（#299 の段階 4） */
interface FakeWorker {
  postMessage: ReturnType<typeof vi.fn>
}
/** version がなければ、答えない前の版 */
const worker = (version?: number, onSkip?: () => void): FakeWorker => ({
  postMessage: vi.fn((data: { type: string }, ports?: MessagePort[]) => {
    if (data.type === USER_DB_VERSION_MESSAGE && version !== undefined) ports?.[0].postMessage(version)
    if (data.type === SKIP_WAITING_MESSAGE) onSkip?.()
  }),
})

interface FakeRegistration {
  active: FakeWorker | null
  waiting: FakeWorker | null
  installing: FakeWorker | null
  update: ReturnType<typeof vi.fn>
  unregister: ReturnType<typeof vi.fn>
}
let registration: FakeRegistration | undefined
const container = { getRegistration: async () => registration } as unknown as ServiceWorkerContainer
const registered = (over: Partial<FakeRegistration> = {}): FakeRegistration => ({
  active: worker(),
  waiting: null,
  installing: null,
  update: vi.fn(async () => {}),
  unregister: vi.fn(async () => {
    registration = undefined
    return true
  }),
  ...over,
})

/** 待ち終わったか */
function start() {
  const done = vi.fn()
  void replaceOldServiceWorker(container).then(done)
  return done
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
})
afterEach(() => {
  vi.useRealTimers()
  registration = undefined
})
/** MessageChannel の知らせは本物の時間で届く */
const messages = () => new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)))

describe("前の版の Service Worker を新しくする", () => {
  it("登録がなければ、すぐ進む", async () => {
    const done = start()
    await messages()
    expect(done).toHaveBeenCalled()
  })

  it("今の版の SW なら、替えずに進む", async () => {
    registration = registered({ active: worker(USER_DB_VERSION), waiting: worker(USER_DB_VERSION) })
    const done = start()
    await messages()
    expect(done).toHaveBeenCalled()
    expect(registration.waiting!.postMessage).not.toHaveBeenCalled()
  })

  it("答えない前の版なら、待っている新しい SW に替わるまで進まない", async () => {
    const waiting = worker(USER_DB_VERSION, () => {
      registration = registered({ active: worker(USER_DB_VERSION) })
    })
    registration = registered({ waiting })
    const done = start()
    await vi.advanceTimersByTimeAsync(2_900)
    expect(done).not.toHaveBeenCalled()
    expect(waiting.postMessage).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(200)
    expect(waiting.postMessage).toHaveBeenCalledWith({ type: SKIP_WAITING_MESSAGE })
    await vi.advanceTimersByTimeAsync(1_000)
    await messages()
    expect(done).toHaveBeenCalled()
  })

  it("新しい SW がまだなければ取りにいき、取れなければ（オフライン）解除せずに待つ", async () => {
    const old = registered({ update: vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))) })
    registration = old
    const done = start()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(old.update.mock.calls.length).toBeGreaterThan(1)
    expect(old.unregister).not.toHaveBeenCalled()
    expect(done).not.toHaveBeenCalled()
  })

  it("取り直しても前の版のままなら、解除して進む", async () => {
    const old = registered()
    registration = old
    const done = start()
    await vi.advanceTimersByTimeAsync(8_000)
    expect(old.unregister).toHaveBeenCalledTimes(1)
    expect(done).toHaveBeenCalled()
  })

  it("今の版の SW の答えが 1 回遅れただけなら、解除しない", async () => {
    const slow = worker(USER_DB_VERSION)
    slow.postMessage.mockImplementationOnce(() => {})
    const current = registered({ active: slow })
    registration = current
    const done = start()
    await vi.advanceTimersByTimeAsync(3_100)
    await messages()
    await vi.advanceTimersByTimeAsync(8_000)
    expect(current.unregister).not.toHaveBeenCalled()
    expect(done).toHaveBeenCalled()
  })
})
