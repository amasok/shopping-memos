"use client"

import { useSyncExternalStore } from "react"
import { isDbBlocked, subscribeDbBlocked } from "@/lib/db/versionEvents"
import { cn } from "@/lib/utils"

interface LoadingSpinnerProps {
  size?: "sm" | "md" | "lg"
  className?: string
}

const sizeClasses = {
  sm: "h-5 w-5 border-2",
  md: "h-8 w-8 border-4",
  lg: "h-12 w-12 border-4",
}

export function LoadingSpinner({ size = "md", className }: LoadingSpinnerProps) {
  return (
    <div
      className={cn(
        "animate-spin rounded-full border-blue-600 border-t-transparent",
        sizeClasses[size],
        className
      )}
    />
  )
}

/**
 * 画面のデータの読み込み中の表示（#295）。
 * スピナーではなく、カードの形に似た灰色の帯（スケルトン）を出す。
 * 支援技術には「読み込み中」とだけ伝え、帯そのものは隠す。
 * 「視差効果を減らす」設定のときは帯を点滅させない。
 * 端末の DB を開けない案内（DbBlockedNotice）が出ている間は、読み込みが進んでいるように見せない（#354）
 */
export function LoadingPage() {
  const blocked = useSyncExternalStore(subscribeDbBlocked, isDbBlocked, () => false)
  if (blocked) return null
  return (
    <div role="status" aria-label="読み込み中" className="space-y-3 px-4 py-6">
      {[0, 1, 2].map((i) => (
        <div
          key={i}
          aria-hidden="true"
          className="h-16 animate-pulse rounded-xl bg-gray-200 motion-reduce:animate-none"
        />
      ))}
    </div>
  )
}
