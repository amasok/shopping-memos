"use client"

import { useCallback, useState, useSyncExternalStore } from "react"

/** 長押しのヒントを閉じたかを覚えるキー（#256。端末ごと。ログインの有無に関係しない） */
export const LONG_PRESS_HINT_KEY = "shopping-memos:long-press-hint-dismissed"

const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 読めなければ「閉じていない」（ヒントを出す） */
function readDismissed(): boolean {
  try {
    return window.localStorage.getItem(LONG_PRESS_HINT_KEY) === "1"
  } catch {
    return false
  }
}

/** サーバーの描画とハイドレーションの間は出さない（端末の記録がわからないため） */
const serverSnapshot = () => true

/**
 * 長押しのヒントを出すかどうか（catalog「長押しのヒント」）
 * localStorage が使えないときも落とさない。書けなければ、その画面の間だけ消す
 */
export function useLongPressHint() {
  const stored = useSyncExternalStore(subscribe, readDismissed, serverSnapshot)
  const [dismissedHere, setDismissedHere] = useState(false)

  const dismiss = useCallback(() => {
    setDismissedHere(true)
    try {
      window.localStorage.setItem(LONG_PRESS_HINT_KEY, "1")
    } catch {
      // 覚えられなくても、今の画面では消す
    }
    listeners.forEach((listener) => listener())
  }, [])

  return { isDismissed: stored || dismissedHere, dismiss }
}
