"use client"

import { useKeyboardInsets } from "@/hooks/useKeyboardInsets"
import { keepTabInside, useKeyLayer, useScrollLock } from "@/hooks/useOverlay"
import { cn } from "@/lib/utils"
import { X } from "lucide-react"
import {
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
} from "react"

/**
 * 中身の下に張り付くボタンの帯（ItemSelector の sticky bottom-0）が隠しうる高さ (px)。
 * 入力中の欄がここに掛かっていたら、見えていないとみなす
 */
const STICKY_FOOTER_HEIGHT = 96

/** シートを開いたときにフォーカスのあった要素と、その外側の要素（内側から順） */
type OpenerPath = readonly HTMLElement[]

function openerPath(): OpenerPath {
  const path: HTMLElement[] = []
  let element = typeof document === "undefined" ? null : document.activeElement
  for (; element && element !== document.body; element = element.parentElement) {
    if (element instanceof HTMLElement) path.push(element)
  }
  return path
}

/**
 * 開いた要素に戻す。もう消えている・押せなくなっているときは、読み上げやキーの操作が画面の先頭からにならないよう、
 * それがあった所を囲む、下のシートか画面の本文（main）に移す。画面ごと替わっていれば何もしない
 */
function returnFocus(path: OpenerPath): void {
  const [opener] = path
  if (opener?.isConnected) opener.focus({ preventScroll: true })
  if (!opener || document.activeElement === opener) return
  path
    .find((element) => element.isConnected)
    ?.closest<HTMLElement>('[role="dialog"], main')
    ?.focus({ preventScroll: true })
}

export interface BottomSheetProps {
  isOpen: boolean
  onClose: () => void
  title?: string
  children: ReactNode
}

export function BottomSheet({
  isOpen,
  onClose,
  title,
  children,
}: BottomSheetProps) {
  const [isVisible, setIsVisible] = useState(false)
  const [isAnimating, setIsAnimating] = useState(false)
  const [opener, setOpener] = useState<OpenerPath>([])
  const titleId = useId()
  const panelRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  // キーボードが出ている間は、見えている範囲の中にシートを置く（#368）
  const keyboard = useKeyboardInsets()
  const hiddenHeight = keyboard ? keyboard.top + keyboard.bottom : 0

  // シートが縮んだとき、入力中の欄がシートの中のスクロールで隠れないようにする。
  // scrollIntoView は見えている範囲まで動かしてしまうので使わない
  useLayoutEffect(() => {
    const content = contentRef.current
    const active = document.activeElement
    if (hiddenHeight === 0 || !content || !active || active === content || !content.contains(active)) return
    const box = content.getBoundingClientRect()
    const field = active.getBoundingClientRect()
    if (field.top >= box.top && field.bottom <= box.bottom - STICKY_FOOTER_HEIGHT) return
    // 見える所の中ほどに置く。欄がシートより高いときは、欄の上の端を優先する
    const room = Math.max(0, (box.height - field.height) / 2)
    content.scrollTop += field.top - box.top - room
  }, [hiddenHeight])

  // isOpenの状態変化に基づいてアニメーション状態を同期
  const [prevIsOpen, setPrevIsOpen] = useState(false)
  if (isOpen !== prevIsOpen) {
    setPrevIsOpen(isOpen)
    if (isOpen) {
      setIsVisible(true)
      // 中身の autoFocus が移す前に覚える
      setOpener(openerPath())
    } else {
      setIsAnimating(false)
    }
  }

  // アニメーション開始とクリーンアップ
  useEffect(() => {
    if (isOpen && isVisible) {
      // 少し遅延させてアニメーションを開始
      const frameId = requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          setIsAnimating(true)
        })
      })
      return () => cancelAnimationFrame(frameId)
    }
  }, [isOpen, isVisible])

  // 閉じるアニメーション完了後に非表示
  useEffect(() => {
    if (!isOpen && isVisible) {
      const timer = setTimeout(() => {
        setIsVisible(false)
      }, 300)
      return () => clearTimeout(timer)
    }
  }, [isOpen, isVisible])

  // 重なっているときは一番上のシートだけが受ける（#388）
  useKeyLayer(isOpen, (e) => {
    if (e.key === "Escape") onClose()
    if (e.key === "Tab" && panelRef.current) keepTabInside(panelRef.current, e)
  })
  useScrollLock(isOpen)

  // 開いたらフォーカスをシートに移し、閉じたら開いた所に戻す（#388）。
  // 中身が自分でフォーカスを取ったとき（入力欄の autoFocus など）と、閉じるときに別の所へ移したときは、そのままにする
  useEffect(() => {
    const panel = panelRef.current
    if (!isOpen || !panel) return
    if (!panel.contains(document.activeElement)) panel.focus({ preventScroll: true })
    // 背景を押すと、シートを囲む main か下のシートにフォーカスが移る。body と同じく、別の所へ移したとはみなさない。
    // シートごと消えるときは、片づけの前に DOM から外れるので、ここで調べておく
    const surrounding = panel.parentElement?.closest('[tabindex="-1"]')
    return () => {
      const active = document.activeElement
      const isLost = !active || active === document.body || active === surrounding || panel.contains(active)
      if (isLost) returnFocus(opener)
    }
  }, [isOpen, opener])

  const handleBackdropClick = (e: MouseEvent) => {
    if (e.target === e.currentTarget) {
      onClose()
    }
  }

  if (!isVisible) return null

  return (
    <div
      className={cn(
        "fixed inset-0 z-50 flex items-end justify-center",
        "transition-colors duration-300",
        isAnimating ? "bg-black/50" : "bg-black/0"
      )}
      style={keyboard ? { paddingTop: keyboard.top, paddingBottom: keyboard.bottom } : undefined}
      onClick={handleBackdropClick}
      data-testid="bottom-sheet"
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        // 閉じる動きの間は、もうダイアログとして扱わない
        {...(isOpen && { role: "dialog", "aria-modal": true, "aria-labelledby": title ? titleId : undefined })}
        className={cn(
          "w-full max-w-lg rounded-t-2xl bg-white shadow-xl focus:outline-none",
          "transform transition-transform duration-300 ease-out",
          "max-h-[85vh] overflow-hidden flex flex-col",
          isAnimating ? "translate-y-0" : "translate-y-full"
        )}
        // 85vh はキーボードの分を引かないので、見えている範囲の高さに替える
        style={keyboard ? { maxHeight: "calc(100% - env(safe-area-inset-top))" } : undefined}
        data-testid="bottom-sheet-panel"
      >
        {/* ヘッダー */}
        <div className="flex items-center justify-between border-b border-gray-200 px-4 py-3">
          <h2 id={titleId} className="text-lg font-semibold text-gray-900" data-testid="bottom-sheet-title">
            {title || ""}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="flex h-10 w-10 items-center justify-center rounded-full text-gray-500 hover:bg-gray-100"
            aria-label="閉じる"
            data-testid="bottom-sheet-close"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* コンテンツ */}
        {/* 中のスクロールを後ろの画面に伝えず、ホームバーの分を空ける（#295） */}
        <div
          ref={contentRef}
          className="flex-1 overflow-y-auto overscroll-contain p-4 pb-[calc(1rem+env(safe-area-inset-bottom))]"
          data-testid="bottom-sheet-content"
        >{children}</div>
      </div>
    </div>
  )
}
