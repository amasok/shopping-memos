"use client"

import { useCallback, useRef, useState } from "react"

export interface Exclusive {
  /**
   * task を走らせて結果を返す。前の task が終わっていなければ、走らせずに null を返す。
   * task が失敗したら、その失敗をそのまま投げる（次の task はまた走らせられる）
   */
  run: <T>(task: () => Promise<T>) => Promise<T | null>
  /** 走っているか（ボタンを押せなくするなど、表示に使う） */
  isRunning: boolean
}

/**
 * 同時に 1 つだけ走らせる（二重押しの守り）。
 * state は次に描くまで変わらず、続けて押されると両方通ることがあるので、判定には ref を使う
 */
export function useExclusive(): Exclusive {
  const running = useRef(false)
  const [isRunning, setIsRunning] = useState(false)

  const run = useCallback(async <T,>(task: () => Promise<T>): Promise<T | null> => {
    if (running.current) return null
    running.current = true
    setIsRunning(true)
    try {
      return await task()
    } finally {
      running.current = false
      setIsRunning(false)
    }
  }, [])

  return { run, isRunning }
}
