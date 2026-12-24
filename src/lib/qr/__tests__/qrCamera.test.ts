import encodeQR from "qr"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { startQrCamera } from "../qrCamera"

/** カメラの映像から QR コードを読む（#300 の 2.6）。カメラと canvas は jsdom にないので、代わりを入れる */
const TEXT = "shopping-memos-join:1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
const SCALE = 4

function fakeStream() {
  const track = Object.assign(new EventTarget(), { stop: vi.fn() })
  return { track, stream: { getTracks: () => [track] } as unknown as MediaStream }
}

/** QR コードを写した画像 */
function picture(text: string) {
  const cells = encodeQR(text, "raw", { border: 4 })
  const size = cells.length * SCALE
  const data = new Uint8ClampedArray(size * size * 4)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const value = cells[Math.floor(y / SCALE)][Math.floor(x / SCALE)] ? 0 : 255
      data.set([value, value, value, 255], (y * size + x) * 4)
    }
  }
  return { width: size, height: size, data }
}

let video: HTMLVideoElement
let getUserMedia: ReturnType<typeof vi.fn>
let camera: ReturnType<typeof fakeStream>
const handlers = { onText: vi.fn<(text: string) => boolean>(), onUnavailable: vi.fn() }
const stops: (() => void)[] = []
const start = () => {
  const stop = startQrCamera(video, handlers)
  stops.push(stop)
  return stop
}

/** 映像に写っているもの */
let shown: ReturnType<typeof picture>
beforeEach(() => {
  camera = fakeStream()
  getUserMedia = vi.fn(async () => camera.stream)
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } })
  handlers.onText.mockReset().mockReturnValue(true)
  handlers.onUnavailable.mockReset()
  shown = picture(TEXT)
  video = document.createElement("video")
  let source: unknown = null
  Object.defineProperties(video, {
    srcObject: { get: () => source, set: (value) => void (source = value) },
    readyState: { get: () => 4 },
    videoWidth: { get: () => shown.width },
    videoHeight: { get: () => shown.height },
  })
  video.play = vi.fn(async () => {})
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(),
    getImageData: () => shown,
  } as never)
})
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** ブラウザーの BarcodeDetector の代わり */
function stubDetector(detect: () => Promise<{ rawValue: string }[]>, formats = ["qr_code"]) {
  const spy = vi.fn(detect)
  class Detector {
    static getSupportedFormats = async () => formats
    detect = spy
  }
  vi.stubGlobal("BarcodeDetector", Detector)
  return spy
}

describe("startQrCamera", () => {
  it("BarcodeDetector がなければ、ライブラリで映像の QR コードを読み、読めたらカメラを止める", async () => {
    start()
    await vi.waitFor(() => expect(handlers.onText).toHaveBeenCalledWith(TEXT))
    expect(getUserMedia).toHaveBeenCalledWith({ video: { facingMode: "environment" }, audio: false })
    expect(camera.track.stop).toHaveBeenCalled()
    expect(video.srcObject).toBeNull()
    expect(handlers.onUnavailable).not.toHaveBeenCalled()
  })

  it("BarcodeDetector があれば使う", async () => {
    const detect = stubDetector(async () => [{ rawValue: "native" }])
    start()
    await vi.waitFor(() => expect(handlers.onText).toHaveBeenCalledWith("native"))
    expect(detect).toHaveBeenCalledWith(video)
  })

  it.each([
    ["QR コードを読めない", () => stubDetector(async () => [], ["ean_13"])],
    ["読むときに失敗する", () => stubDetector(async () => Promise.reject(new Error("no service")))],
  ])("BarcodeDetector が%sなら、ライブラリに替える", async (_, stub) => {
    stub()
    start()
    await vi.waitFor(() => expect(handlers.onText).toHaveBeenCalledWith(TEXT))
    expect(handlers.onUnavailable).not.toHaveBeenCalled()
  })

  it("使わない文字列なら、読み続ける", async () => {
    let count = 0
    stubDetector(async () => [{ rawValue: `code ${++count}` }])
    handlers.onText.mockImplementation((text) => text === "code 3")
    start()
    await vi.waitFor(() => expect(handlers.onText).toHaveBeenCalledTimes(3))
    expect(camera.track.stop).toHaveBeenCalled()
  })

  it("許可されないときは、使えないと知らせる", async () => {
    getUserMedia.mockRejectedValue(new DOMException("denied", "NotAllowedError"))
    start()
    await vi.waitFor(() => expect(handlers.onUnavailable).toHaveBeenCalledTimes(1))
  })

  it("カメラの仕組みがないブラウザーでも、使えないと知らせる", async () => {
    vi.stubGlobal("navigator", {})
    start()
    await vi.waitFor(() => expect(handlers.onUnavailable).toHaveBeenCalledTimes(1))
  })

  it("途中でカメラを取り上げられたら、使えないと知らせる", async () => {
    stubDetector(async () => [])
    start()
    await vi.waitFor(() => expect(video.play).toHaveBeenCalled())
    camera.track.dispatchEvent(new Event("ended"))
    expect(handlers.onUnavailable).toHaveBeenCalledTimes(1)
    expect(camera.track.stop).toHaveBeenCalled()
  })

  it("許可を待っている間に閉じても、カメラを使ったままにしない", async () => {
    let allow: (stream: MediaStream) => void = () => {}
    getUserMedia.mockReturnValue(new Promise<MediaStream>((resolve) => (allow = resolve)))
    start()()
    allow(camera.stream)
    await vi.waitFor(() => expect(camera.track.stop).toHaveBeenCalled())
    expect(video.play).not.toHaveBeenCalled()
    expect(handlers.onUnavailable).not.toHaveBeenCalled()
  })

  it("調べている間に閉じたら、読めた文字列を渡さない", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      let found: (codes: { rawValue: string }[]) => void = () => {}
      const detect = stubDetector(() => new Promise((resolve) => (found = resolve)))
      const stop = start()
      await vi.waitFor(() => expect(detect).toHaveBeenCalled())
      stop()
      found([{ rawValue: TEXT }])
      // 次のコマを調べるはずの時刻も過ぎる
      await vi.advanceTimersByTimeAsync(1000)
      expect(handlers.onText).not.toHaveBeenCalled()
      expect(detect).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
