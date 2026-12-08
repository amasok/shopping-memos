"use client"

import { cn } from "@/lib/utils"
import { Undo2 } from "lucide-react"
import { useRef, useState } from "react"

/** 向きを決めるまでの指の動き（px） */
const DIRECTION_LOCK_PX = 10

// リストから外す用（買いたいものに戻す）
interface SwipeToRemoveProps {
  children: React.ReactNode
  onRemove: () => void
  removeLabel?: string
  threshold?: number
  className?: string
}

export function SwipeToRemove({
  children,
  onRemove,
  removeLabel = "外す",
  threshold = 80,
  className,
}: SwipeToRemoveProps) {
  const [translateX, setTranslateX] = useState(0)
  const [isDragging, setIsDragging] = useState(false)
  const startX = useRef(0)
  const startY = useRef(0)
  // 指の向き。動きが小さいうちは決めない（null）。縦なら離すまでスワイプしない（#257）
  const direction = useRef<"horizontal" | "vertical" | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)

  const handleTouchStart = (e: React.TouchEvent) => {
    startX.current = e.touches[0].clientX
    startY.current = e.touches[0].clientY ?? 0
    direction.current = null
    setIsDragging(true)
  }

  const handleTouchMove = (e: React.TouchEvent) => {
    if (!isDragging) return

    const diffX = e.touches[0].clientX - startX.current
    const diffY = (e.touches[0].clientY ?? 0) - startY.current

    if (direction.current === null) {
      if (Math.max(Math.abs(diffX), Math.abs(diffY)) <= DIRECTION_LOCK_PX) return
      // 縦の量が横の量以上なら縦のスクロールとして扱う
      direction.current = Math.abs(diffY) >= Math.abs(diffX) ? "vertical" : "horizontal"
    }
    // 横に決まったあとでも、縦の量が横の量以上になったら、離すまで縦として扱う
    if (direction.current === "horizontal" && Math.abs(diffY) >= Math.abs(diffX)) {
      direction.current = "vertical"
      setTranslateX(0)
    }
    if (direction.current === "vertical") return

    // 左方向のみ許可
    if (diffX < 0) {
      setTranslateX(Math.max(diffX, -150))
    } else {
      setTranslateX(0)
    }
  }

  const handleTouchEnd = () => {
    setIsDragging(false)

    if (direction.current === "horizontal" && translateX < -threshold) {
      setTranslateX(-150)
      setTimeout(() => {
        onRemove()
        setTranslateX(0)
      }, 200)
    } else {
      setTranslateX(0)
    }
    direction.current = null
  }

  const handleTouchCancel = () => {
    setIsDragging(false)
    setTranslateX(0)
    direction.current = null
  }

  const showRemove = translateX < -20

  return (
    <div ref={containerRef} className={cn("relative overflow-hidden", className)}>
      {/* 外すアクション背景 */}
      <div
        className={cn(
          "absolute inset-y-0 right-0 flex items-center justify-end",
          "bg-orange-500 text-white",
          "transition-opacity duration-200",
          showRemove ? "opacity-100" : "opacity-0"
        )}
        style={{ width: Math.abs(translateX) }}
      >
        <div className="flex items-center gap-2 px-4">
          <Undo2 className="h-5 w-5" />
          <span className="text-sm font-medium">{removeLabel}</span>
        </div>
      </div>

      {/* コンテンツ */}
      <div
        className={cn(
          "relative bg-white",
          !isDragging && "transition-transform duration-200"
        )}
        style={{ transform: `translateX(${translateX}px)` }}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchCancel}
      >
        {children}
      </div>
    </div>
  )
}
