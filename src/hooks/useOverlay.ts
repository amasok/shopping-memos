"use client"

import { useEffect, useRef } from "react"

/**
 * 重なっている層（シート・選ぶモードなど）と、背景のスクロールの止め方を 1 か所で持つ（#388）
 *
 * 層は開いた順に積み、キーは一番上の層だけが受ける。`<dialog>` の showModal はどの層よりも上に出て、
 * Esc も自分で受けるので、開いている間はどの層にも渡さない
 */
interface Layer {
  onKeyDown: (event: KeyboardEvent) => void
}

const layers: Layer[] = []

function handleKeyDown(event: KeyboardEvent) {
  if (document.querySelector("dialog[open]")) return
  layers.at(-1)?.onKeyDown(event)
}

/** 開いている間、一番上にあるときだけキーを受ける */
export function useKeyLayer(isActive: boolean, onKeyDown: (event: KeyboardEvent) => void): void {
  const latest = useRef(onKeyDown)
  useEffect(() => {
    latest.current = onKeyDown
  })

  useEffect(() => {
    if (!isActive) return
    const layer: Layer = { onKeyDown: (event) => latest.current(event) }
    if (layers.length === 0) window.addEventListener("keydown", handleKeyDown)
    layers.push(layer)
    return () => {
      layers.splice(layers.indexOf(layer), 1)
      if (layers.length === 0) window.removeEventListener("keydown", handleKeyDown)
    }
  }, [isActive])
}

let lockCount = 0
let overflowBeforeLock = ""

/** 開いている間、背景のスクロールを止める。重なっているときは、最後の 1 枚が閉じたら戻す */
export function useScrollLock(isActive: boolean): void {
  useEffect(() => {
    if (!isActive) return
    if (lockCount === 0) {
      overflowBeforeLock = document.body.style.overflow
      document.body.style.overflow = "hidden"
    }
    lockCount += 1
    return () => {
      lockCount -= 1
      if (lockCount === 0) document.body.style.overflow = overflowBeforeLock
    }
  }, [isActive])
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** Tab で container の外に出そうなら、反対の端へ回す */
export function keepTabInside(container: HTMLElement, event: KeyboardEvent): void {
  const targets = container.querySelectorAll<HTMLElement>(FOCUSABLE)
  if (targets.length === 0) return
  const first = targets[0]
  const last = targets[targets.length - 1]
  const active = document.activeElement
  const isOutside = !container.contains(active)
  if (event.shiftKey ? isOutside || active === first || active === container : isOutside || active === last) {
    event.preventDefault()
    ;(event.shiftKey ? last : first).focus()
  }
}
