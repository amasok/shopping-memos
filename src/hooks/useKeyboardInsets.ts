import { useMemo, useSyncExternalStore } from "react"

export interface KeyboardInsets {
  /** 見えている範囲より上に隠れた高さ (px) */
  top: number
  /** 見えている範囲より下に隠れた高さ (px)。ふつうはキーボードの分 */
  bottom: number
}

/** これより小さい差は、アドレスバーの出入りなどとみなす */
const MIN_KEYBOARD_HEIGHT = 100

function subscribe(onChange: () => void): () => void {
  const viewport = window.visualViewport
  if (!viewport) return () => {}
  viewport.addEventListener("resize", onChange)
  viewport.addEventListener("scroll", onChange)
  return () => {
    viewport.removeEventListener("resize", onChange)
    viewport.removeEventListener("scroll", onChange)
  }
}

/** 値が同じなら描き直さないよう、文字列で返す */
function getSnapshot(): string | null {
  const viewport = window.visualViewport
  // 指で拡大しているときは、縮んだ分がキーボードとは限らない
  if (!viewport || viewport.scale > 1.01) return null
  const hidden = document.documentElement.clientHeight - viewport.height
  if (hidden < MIN_KEYBOARD_HEIGHT) return null
  const top = Math.min(Math.max(0, Math.round(viewport.offsetTop)), Math.round(hidden))
  return `${top},${Math.round(hidden) - top}`
}

/**
 * キーボードで隠れている高さを返す。キーボードが出ていなければ null。
 * iOS と Android の Chrome は、キーボードが出ても画面 (layout viewport) の大きさを変えず、
 * 見えている範囲 (visual viewport) だけを縮めて動かす。fixed の要素はそのままでは見えない所に外れる
 */
export function useKeyboardInsets(): KeyboardInsets | null {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, () => null)
  return useMemo(() => {
    if (snapshot === null) return null
    const [top, bottom] = snapshot.split(",").map(Number)
    return { top, bottom }
  }, [snapshot])
}
