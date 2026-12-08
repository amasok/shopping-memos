"use client"

import { Info, X } from "lucide-react"

/** 長押しのヒント（#256。catalog「長押しのヒント」） */
export function LongPressHint({ onDismiss }: { onDismiss: () => void }) {
  return (
    <div
      className="flex items-center gap-2 rounded-lg bg-blue-50 px-3 py-2 text-sm text-blue-800"
      data-testid="long-press-hint"
    >
      <Info className="h-4 w-4 shrink-0" aria-hidden="true" />
      <p className="flex-1">商品を長押しすると、まとめて選べます</p>
      <button
        type="button"
        onClick={onDismiss}
        className="rounded-full p-1 text-blue-700 hover:bg-blue-100"
        aria-label="ヒントを閉じる"
        data-testid="long-press-hint-close"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  )
}
