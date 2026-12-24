"use client"

import { useSync } from "@/contexts/SyncContext"
import { cn } from "@/lib/utils"

/** 自分が承認できる申し込みの件数の印（#300）。groupId を渡さなければ、全部のグループの合計。0 件なら何も出さない */
export function RequestBadge({ groupId, className }: { groupId?: string; className?: string }) {
  const { requestCounts } = useSync()
  const count =
    groupId === undefined
      ? [...requestCounts.values()].reduce((sum, value) => sum + value, 0)
      : (requestCounts.get(groupId) ?? 0)
  if (count === 0) return null
  return (
    <span
      className={cn(
        "flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-red-600 px-1 text-xs font-bold text-white",
        className
      )}
      data-testid="request-badge"
    >
      <span className="sr-only">承認待ち </span>
      {count}
      <span className="sr-only"> 件</span>
    </span>
  )
}
