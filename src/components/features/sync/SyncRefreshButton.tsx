"use client"

import { RefreshCw } from "lucide-react"
import { headerIconButtonClass } from "@/components/layouts/headerStyles"
import { useSync } from "@/contexts/SyncContext"
import { useToast } from "@/contexts/ToastContext"
import { useConnectivity } from "@/hooks/useConnectivity"
import { cn } from "@/lib/utils"

export const REFRESHED_TOAST_TEXT = "最新の状態です"
/** 失敗の句（ui-feedback「失敗の文言」の形で showError が文にする） */
export const REFRESH_FAILED_PHRASE = "最新の状態にできませんでした"

const timeOf = (date: Date | null) => date?.getTime() ?? null

/**
 * 手動の更新（#62 O9 の D7。sync「手動の更新」）。push → pull をして、最終同期の時刻が変われば「最新の状態です」、
 * 変わらなければ失敗を知らせる（SyncEngine.sync() は失敗を投げずに状態に残すため。時計のずれの補正で値が戻ることが
 * あるので、大小では比べない）。同期の間とオフラインのときは押せない
 */
export function SyncRefreshButton() {
  const { engine, isSyncing, sync } = useSync()
  const { isOffline, isLocalMode } = useConnectivity()
  const { showToast, showError } = useToast()
  if (!isLocalMode) return null

  const handleClick = async () => {
    if (!engine) return
    const before = timeOf(engine.getState().lastSyncAt)
    try {
      await sync()
    } catch (error) {
      console.error("Refresh failed:", error)
    }
    const after = timeOf(engine.getState().lastSyncAt)
    if (after !== null && after !== before) showToast({ message: REFRESHED_TOAST_TEXT })
    else showError(REFRESH_FAILED_PHRASE)
  }

  return (
    <button
      type="button"
      aria-label="最新の状態にする"
      data-testid="sync-refresh-button"
      onClick={() => void handleClick()}
      disabled={!engine || isSyncing || isOffline}
      className={cn(headerIconButtonClass, "disabled:opacity-50 disabled:hover:bg-transparent")}
    >
      <RefreshCw className={cn("h-5 w-5", isSyncing && "animate-spin")} aria-hidden="true" />
    </button>
  )
}
