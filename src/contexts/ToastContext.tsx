"use client"

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { Toast, type ToastAction, type ToastTone } from "@/components/ui/Toast"
import { failureMessage, isOnline } from "@/lib/failureMessage"

/** 知らせを出している時間（#259 の design.md「決めたこと」3） */
export const TOAST_DURATION_MS = 5000

export interface ShowToastOptions {
  message: string
  tone?: ToastTone
  action?: ToastAction
}

interface ToastContextValue {
  /** 知らせを出す。出ている知らせは置き換える。返す ID は dismissToast に渡す */
  showToast: (options: ShowToastOptions) => number
  /** その ID の知らせがまだ出ていれば閉じる（置き換わった後の知らせは閉じない） */
  dismissToast: (id: number) => void
  /** 失敗の知らせを出す。phrase は「保存できませんでした」のような失敗の句 */
  showError: (phrase: string) => void
}

interface ToastState extends Required<Pick<ShowToastOptions, "message" | "tone">> {
  id: number
  action?: ToastAction
}

const noop = () => {}
/** Provider の外（単体のテストなど）では何もしない */
const fallback: ToastContextValue = { showToast: () => 0, dismissToast: noop, showError: noop }

const ToastContext = createContext<ToastContextValue | null>(null)

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<ToastState | null>(null)
  const nextId = useRef(0)
  // 操作のボタンを 1 回だけ実行するための印（同じ知らせの二度押しを止める）
  const actedId = useRef<number | null>(null)

  const showToast = useCallback(({ message, tone = "info", action }: ShowToastOptions) => {
    nextId.current += 1
    const id = nextId.current
    setToast({ id, message, tone, action })
    return id
  }, [])

  const dismissToast = useCallback((id: number) => {
    setToast((cur) => (cur?.id === id ? null : cur))
  }, [])

  const showError = useCallback(
    (phrase: string) => {
      showToast({ tone: "error", message: failureMessage(phrase, { online: isOnline() }) })
    },
    [showToast]
  )

  const close = useCallback(() => setToast(null), [])

  const toastId = toast?.id
  useEffect(() => {
    if (toastId === undefined) return
    const timer = setTimeout(() => {
      setToast((cur) => (cur?.id === toastId ? null : cur))
    }, TOAST_DURATION_MS)
    return () => clearTimeout(timer)
  }, [toastId])

  const handleAction = useCallback(() => {
    if (!toast?.action || actedId.current === toast.id) return
    actedId.current = toast.id
    setToast(null)
    toast.action.onClick()
  }, [toast])

  const value = useMemo(() => ({ showToast, dismissToast, showError }), [showToast, dismissToast, showError])

  const toastElement = toast && (
    <Toast
      key={toast.id}
      message={toast.message}
      tone={toast.tone}
      action={toast.action}
      onAction={handleAction}
      onClose={close}
    />
  )

  return (
    <ToastContext.Provider value={value}>
      {children}
      {/* 失敗でない知らせの live region は常に置いておく（中身だけ入れ替えると読み上げが安定する。#259 のレビュー） */}
      <div role="status" aria-live="polite">
        {toast && toast.tone !== "error" && toastElement}
      </div>
      {toast && toast.tone === "error" && (
        <Toast
          key={toast.id}
          role="alert"
          message={toast.message}
          tone={toast.tone}
          action={toast.action}
          onAction={handleAction}
          onClose={close}
        />
      )}
    </ToastContext.Provider>
  )
}

export function useToast(): ToastContextValue {
  return useContext(ToastContext) ?? fallback
}
