"use client"

import { cn } from "@/lib/utils"

/**
 * オンラインでしかできない操作を押せないときに添える文（#62 O9 の D6）。
 * hover のツールチップはスマホで見えないので、小さな灰色の文で出す。ボタンの aria-describedby に id を渡す
 */
export function OnlineOnlyHint({ id, hint, className }: { id: string; hint: string | null; className?: string }) {
  if (!hint) return null
  return (
    <p id={id} data-testid="online-only-hint" className={cn("text-xs text-gray-500", className)}>
      {hint}
    </p>
  )
}
