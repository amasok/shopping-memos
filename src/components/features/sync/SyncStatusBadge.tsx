"use client"

import { useEffect, useState } from "react"
import { useSync } from "@/contexts/SyncContext"
import { useConnectivity } from "@/hooks/useConnectivity"
import { FailedOperationsSheet } from "./FailedOperationsSheet"

/** 「同期済み」を出している時間 */
export const SYNCED_DISPLAY_MS = 3000

/**
 * ヘッダーの右の同期の状態（#62 O9 の D7。sync「同期の状態の表示」）。ローカルファーストでログイン中だけ出す。
 * - 送信できない変更があれば、赤い「送信できない変更 N」（押すと一覧のシートが開く）
 * - そうでなく未送信があれば「未同期 N」
 * - 未送信があった状態から 0 件になったら「同期済み」を 3 秒出す
 */
export function SyncStatusBadge() {
  const { pendingCount, failedCount } = useSync()
  const { isLocalMode } = useConnectivity()
  const [sheetOpen, setSheetOpen] = useState(false)
  const [prevPending, setPrevPending] = useState(pendingCount)
  const [showSynced, setShowSynced] = useState(false)

  // 前の描画との差で「同期済み」を決める（描画中の setState。effect で setState しない）
  if (pendingCount !== prevPending) {
    setPrevPending(pendingCount)
    setShowSynced(prevPending > 0 && pendingCount === 0 && failedCount === 0)
  }

  // 送信できない変更が外から（別のタブの破棄など）0 件になったら、シートを閉じる（あとで新しい failed が出ても勝手に開かない）
  if (sheetOpen && failedCount === 0) setSheetOpen(false)

  useEffect(() => {
    if (!showSynced) return
    const timer = setTimeout(() => setShowSynced(false), SYNCED_DISPLAY_MS)
    return () => clearTimeout(timer)
  }, [showSynced])

  if (!isLocalMode) return null

  if (failedCount > 0 || sheetOpen) {
    return (
      <>
        {failedCount > 0 && (
          <button
            type="button"
            onClick={() => setSheetOpen(true)}
            data-testid="sync-status-failed"
            className="flex min-h-11 items-center rounded-full px-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            <span className="rounded-full bg-red-600 px-2.5 py-1 text-xs font-semibold text-white">
              送信できない変更 {failedCount}
            </span>
          </button>
        )}
        <FailedOperationsSheet isOpen={sheetOpen} onClose={() => setSheetOpen(false)} />
      </>
    )
  }

  if (pendingCount > 0) {
    return (
      <span role="status" data-testid="sync-status" className="px-1 text-xs text-white">
        未同期 {pendingCount}
      </span>
    )
  }

  if (showSynced) {
    return (
      <span role="status" data-testid="sync-status" className="px-1 text-xs text-white">
        同期済み
      </span>
    )
  }

  return null
}
