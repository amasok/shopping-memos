/**
 * カメラの映像から QR コードを読む（#300。design-invite.md の「QR コード」）。
 * 映像は端末の外に出さない。読んだ文字列には秘密が入りうるので、ログにもエラーにも出さない
 */

/** 1 コマを調べ終えてから、次を調べるまでの間 */
const SCAN_INTERVAL_MS = 150
/** JavaScript で読むときの、映像の長い辺の上限（大きいと 1 コマに時間がかかる） */
const MAX_SIDE = 800

/** 映像に写っている QR コードの文字列を返す */
type FrameReader = (video: HTMLVideoElement) => Promise<string[]>

interface NativeDetector {
  detect(source: HTMLVideoElement): Promise<{ rawValue: string }[]>
}
interface NativeDetectorClass {
  new (options: { formats: string[] }): NativeDetector
  getSupportedFormats(): Promise<string[]>
}

/** ブラウザーの BarcodeDetector。QR コードを読めなければ null */
async function nativeReader(): Promise<FrameReader | null> {
  const Detector = (globalThis as { BarcodeDetector?: NativeDetectorClass }).BarcodeDetector
  if (!Detector) return null
  try {
    if (!(await Detector.getSupportedFormats()).includes("qr_code")) return null
    const detector = new Detector({ formats: ["qr_code"] })
    return async (video) => (await detector.detect(video)).map(({ rawValue }) => rawValue)
  } catch {
    return null
  }
}

/** JavaScript のライブラリ。使うときだけ読み込む */
async function libraryReader(canvas: HTMLCanvasElement): Promise<FrameReader> {
  const { decodeQR } = await import("qr/decode.js")
  return async (video) => {
    const scale = Math.min(1, MAX_SIDE / Math.max(video.videoWidth, video.videoHeight))
    const width = Math.floor(video.videoWidth * scale)
    const height = Math.floor(video.videoHeight * scale)
    const context = canvas.getContext("2d", { willReadFrequently: true })
    if (!context || width === 0 || height === 0) return []
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
    context.drawImage(video, 0, 0, width, height)
    const image = context.getImageData(0, 0, width, height)
    try {
      return [decodeQR(image)]
    } catch {
      // QR コードが写っていない
      return []
    }
  }
}

export interface QrCameraHandlers {
  /** 読んだ文字列。true を返すと、カメラを止めて読むのをやめる */
  onText: (text: string) => boolean
  /** カメラを使えない（許可されない・カメラがない・途中で使えなくなった） */
  onUnavailable: () => void
}

/** 背面のカメラを使い始める。返す関数で止める（許可を待っている間に止めても、カメラを使ったままにしない） */
export function startQrCamera(video: HTMLVideoElement, { onText, onUnavailable }: QrCameraHandlers): () => void {
  let isStopped = false
  let stream: MediaStream | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  const canvas = document.createElement("canvas")

  const stop = () => {
    isStopped = true
    clearTimeout(timer)
    for (const track of stream?.getTracks() ?? []) track.stop()
    stream = null
    video.srcObject = null
    // 最後に写した QR コードを残さない
    canvas.width = 0
    canvas.height = 0
  }
  const fail = () => {
    if (isStopped) return
    stop()
    onUnavailable()
  }

  const run = async () => {
    const opened = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "environment" },
      audio: false,
    })
    if (isStopped) {
      for (const track of opened.getTracks()) track.stop()
      return
    }
    stream = opened
    for (const track of opened.getTracks()) track.addEventListener("ended", fail)
    video.srcObject = opened
    await video.play()
    const native = await nativeReader()
    let isNative = native !== null
    let read = native ?? (await libraryReader(canvas))

    const scan = async () => {
      if (isStopped) return
      let texts: string[] = []
      try {
        if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) texts = await read(video)
      } catch (error) {
        // BarcodeDetector があっても、読む仕組みが端末に入っていないことがある
        if (!isNative) throw error
        isNative = false
        read = await libraryReader(canvas)
      }
      // 調べている間に止められた
      if (isStopped) return
      if (texts.some((text) => onText(text))) return stop()
      timer = setTimeout(() => void scan().catch(fail), SCAN_INTERVAL_MS)
    }
    await scan()
  }

  // mediaDevices がない（安全でない接続・古いブラウザー）ときも、ここに来る
  void run().catch(fail)
  return stop
}
