"use client"

import { X } from "lucide-react"
import { cn } from "@/lib/utils"

export type ToastTone = "error" | "info"

export interface ToastAction {
  label: string
  onClick: () => void
}

export interface ToastProps {
  message: string
  tone: ToastTone
  action?: ToastAction
  onAction?: () => void
  onClose: () => void
}

/**
 * 画面の上に重ねる短い知らせ（#259）。ボトムシート（z-50）より上に出す。
 * 読み上げの role は ToastProvider が付ける（失敗は role="alert" の要素で包み、
 * それ以外は常に置いてある role="status" の live region の中に出す。#257・#262）。
 */
export function Toast({ message, tone, action, onAction, onClose }: ToastProps) {
  return (
    <div
      data-testid="toast"
      data-tone={tone}
      className={cn(
        "fixed inset-x-4 top-[calc(env(safe-area-inset-top)+1rem)] z-[60] mx-auto flex max-w-md items-center gap-3 rounded-lg px-4 py-3 text-sm shadow-lg",
        tone === "error" ? "bg-red-700 text-white" : "bg-gray-900 text-white"
      )}
    >
      <span className="flex-1" data-testid="toast-message">
        {message}
      </span>
      {action && (
        <button
          type="button"
          onClick={onAction}
          className="shrink-0 rounded px-2 py-1 font-semibold underline underline-offset-2 hover:bg-white/10"
          data-testid="toast-action"
        >
          {action.label}
        </button>
      )}
      <button
        type="button"
        onClick={onClose}
        aria-label="閉じる"
        className="shrink-0 rounded p-1 hover:bg-white/10"
        data-testid="toast-close"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  )
}
