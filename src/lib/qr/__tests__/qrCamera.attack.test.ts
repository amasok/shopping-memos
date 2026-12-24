import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { flushPromises } from "@/test/settle"
import { startQrCamera } from "../qrCamera"

/** カメラの track が残らないことを、失敗と中断の場合で確かめる（#300 の 2.6） */
function fakeStream() {
  const tracks = [0, 1].map(() => Object.assign(new EventTarget(), { stop: vi.fn() }))
  return { tracks, stream: { getTracks: () => tracks } as unknown as MediaStream }
}

let video: HTMLVideoElement
let camera: ReturnType<typeof fakeStream>
const handlers = { onText: vi.fn<(text: string) => boolean>(), onUnavailable: vi.fn() }
const stoppedAll = () => camera.tracks.every((track) => track.stop.mock.calls.length > 0)

beforeEach(() => {
  camera = fakeStream()
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn(async () => camera.stream) } })
  handlers.onText.mockReset().mockReturnValue(true)
  handlers.onUnavailable.mockReset()
  video = document.createElement("video")
  let source: unknown = null
  Object.defineProperties(video, {
    srcObject: { get: () => source, set: (value) => void (source = value) },
    readyState: { get: () => 4 },
  })
  video.play = vi.fn(async () => {})
})
afterEach(() => vi.unstubAllGlobals())

describe("startQrCamera の後片づけ", () => {
  it("映像を流せないときは、すべての track を止めて、使えないと知らせる", async () => {
    video.play = vi.fn(async () => Promise.reject(new DOMException("blocked", "NotAllowedError")))
    startQrCamera(video, handlers)
    await vi.waitFor(() => expect(handlers.onUnavailable).toHaveBeenCalledTimes(1))
    expect(stoppedAll()).toBe(true)
    expect(video.srcObject).toBeNull()
  })

  it("映像を流し始める前に閉じると、track を止め、読み取りを始めず、知らせもしない", async () => {
    let fail: (error: unknown) => void = () => {}
    video.play = vi.fn(() => new Promise<void>((_, reject) => (fail = reject)))
    const stop = startQrCamera(video, handlers)
    await vi.waitFor(() => expect(video.play).toHaveBeenCalled())
    stop()
    expect(stoppedAll()).toBe(true)
    fail(new DOMException("removed", "AbortError"))
    await flushPromises()
    expect(handlers.onUnavailable).not.toHaveBeenCalled()
    expect(handlers.onText).not.toHaveBeenCalled()
  })

  it("閉じた後に track が終わっても、知らせない。2 回閉じてもよい", async () => {
    const stop = startQrCamera(video, handlers)
    await vi.waitFor(() => expect(video.play).toHaveBeenCalled())
    stop()
    stop()
    camera.tracks[0].dispatchEvent(new Event("ended"))
    expect(handlers.onUnavailable).not.toHaveBeenCalled()
  })

  it("読む仕組みが両方とも使えなければ、カメラを止める", async () => {
    class Detector {
      static getSupportedFormats = async () => ["qr_code"]
      detect = async () => Promise.reject(new Error("no service"))
    }
    vi.stubGlobal("BarcodeDetector", Detector)
    // ライブラリに替えた後の読み取りも失敗させる
    Object.defineProperties(video, {
      videoWidth: { get: () => 100 },
      videoHeight: { get: () => 100 },
    })
    const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: () => {
        throw new Error("canvas")
      },
    } as never)
    startQrCamera(video, handlers)
    await vi.waitFor(() => expect(handlers.onUnavailable).toHaveBeenCalledTimes(1))
    expect(stoppedAll()).toBe(true)
    context.mockRestore()
  })
})
