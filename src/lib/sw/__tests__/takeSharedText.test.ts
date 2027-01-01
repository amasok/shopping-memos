// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest"
import { SHARED_TEXT_WAIT_MS, takeSharedText } from "../takeSharedText"

const CLIPPED = { text: "牛乳", isClipped: false, isLastLineCut: false }
/** 決まった答えを返す Service Worker（answer がなければ答えない） */
const workerAnswering = (...answer: unknown[]) => ({
  postMessage: vi.fn((_: unknown, [port]: MessagePort[]) => {
    if (answer.length > 0) port.postMessage(answer[0])
    port.close()
  }),
})
const stubWorker = (controller: unknown) => vi.stubGlobal("navigator", { serviceWorker: { controller } })

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("受け取った文を Service Worker に尋ねる（#493）", () => {
  it("持っていれば受け取る", async () => {
    const worker = workerAnswering(CLIPPED)
    stubWorker(worker)
    expect(await takeSharedText()).toEqual(CLIPPED)
    expect(worker.postMessage).toHaveBeenCalledTimes(1)
  })

  it.each([[null], ["牛乳"], [{ text: 1 }], [{}]])("文でない答え（%j）は null", async (answer) => {
    stubWorker(workerAnswering(answer))
    expect(await takeSharedText()).toBeNull()
  })

  it("Service Worker がなければ、待たずに null", async () => {
    stubWorker(null)
    expect(await takeSharedText()).toBeNull()
    vi.stubGlobal("navigator", {})
    expect(await takeSharedText()).toBeNull()
  })

  it("答えがなければ、3 秒で諦める", async () => {
    vi.useFakeTimers()
    stubWorker(workerAnswering())
    const asked = takeSharedText()
    await vi.advanceTimersByTimeAsync(SHARED_TEXT_WAIT_MS)
    expect(await asked).toBeNull()
  })
})
