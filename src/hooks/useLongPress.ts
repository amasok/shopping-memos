"use client"

import { useCallback, useEffect, useRef, type MouseEvent, type PointerEvent } from "react"

export interface LongPressOptions {
  /** 長押しになるまでの時間（ms） */
  delay?: number
  /** 押した位置からこれを超えて動いたら取り消す（px） */
  moveTolerance?: number
  /** false なら長押しを判定しない（click はそのまま届く） */
  enabled?: boolean
}

export interface LongPressHandlers {
  onPointerDown: (e: PointerEvent) => void
  onPointerMove: (e: PointerEvent) => void
  onPointerUp: () => void
  onPointerCancel: () => void
  onPointerLeave: () => void
  onClickCapture: (e: MouseEvent) => void
  onContextMenu: (e: MouseEvent) => void
}

/**
 * 長押しの判定（#256。catalog「商品の長押しの判定」）
 *
 * - Pointer Events でタッチとマウスを 1 つの経路で扱う。マウスは主ボタン（button 0）だけ
 * - 押した位置から moveTolerance を超えて動く・離す・pointercancel（スクロール）で取り消す
 * - 長押しが成立したら、その押下に続く click を 1 回だけ無視する（次の pointerdown でも印を消す）
 * - 押している間と成立の直後は contextmenu を出さない（モバイルの長押しのメニュー）
 */
export function useLongPress(
  onLongPress: () => void,
  { delay = 500, moveTolerance = 10, enabled = true }: LongPressOptions = {}
): LongPressHandlers {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const origin = useRef<{ x: number; y: number } | null>(null)
  const fired = useRef(false)
  const pressing = useRef(false)
  const callback = useRef(onLongPress)

  useEffect(() => {
    callback.current = onLongPress
  }, [onLongPress])

  const cancel = useCallback(() => {
    if (timer.current) {
      clearTimeout(timer.current)
      timer.current = null
    }
    origin.current = null
  }, [])

  // 外れたときにタイマーを残さない
  useEffect(() => cancel, [cancel])

  const onPointerDown = useCallback(
    (e: PointerEvent) => {
      fired.current = false
      pressing.current = true
      cancel()
      if (!enabled) return
      if (e.pointerType === "mouse" && e.button !== 0) return
      origin.current = { x: e.clientX, y: e.clientY }
      timer.current = setTimeout(() => {
        timer.current = null
        origin.current = null
        fired.current = true
        callback.current()
      }, delay)
    },
    [cancel, delay, enabled]
  )

  const onPointerMove = useCallback(
    (e: PointerEvent) => {
      const start = origin.current
      if (!start) return
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > moveTolerance) cancel()
    },
    [cancel, moveTolerance]
  )

  const onClickCapture = useCallback((e: MouseEvent) => {
    if (!fired.current) return
    fired.current = false
    e.preventDefault()
    e.stopPropagation()
  }, [])

  const onContextMenu = useCallback((e: MouseEvent) => {
    if (timer.current || fired.current) e.preventDefault()
  }, [])

  const onPointerUp = useCallback(() => {
    pressing.current = false
    cancel()
  }, [cancel])

  // 押したまま外へ出た・取り消された押下には、続く click がこの要素に来ない。
  // 印を残すと、あとのキーボードの click（pointerdown なし）を飲み込むので消す
  // （タッチは離した後にも pointerleave が来るが、そのあとの click は飲み込む）
  const onPointerLeave = useCallback(() => {
    if (pressing.current) fired.current = false
    pressing.current = false
    cancel()
  }, [cancel])

  const onPointerCancel = useCallback(() => {
    fired.current = false
    pressing.current = false
    cancel()
  }, [cancel])

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onPointerLeave,
    onClickCapture,
    onContextMenu,
  }
}
