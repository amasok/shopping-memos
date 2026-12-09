"use client"

import { WifiOff } from "lucide-react"
import { useAuth } from "@/contexts/AuthContext"
import { useConnectivity } from "@/hooks/useConnectivity"

export const OFFLINE_BANNER_TEXT = "オフライン — 変更はこの端末に保存されます"

/**
 * ヘッダーのバーのすぐ下に出す知らせ（#62 O9 の D5。offline-support.md の OfflineBanner）。
 * 段階 1 はオフラインの知らせだけ。ローカルファーストでログイン中（authenticated・offline）にオフラインのときに出す。
 * セッション切れの知らせは段階 3 でここに足す
 */
export function ConnectionBanner() {
  const { status } = useAuth()
  const { isOffline, isLocalMode } = useConnectivity()
  const signedIn = status === "authenticated" || status === "offline"
  if (!isLocalMode || !signedIn || !isOffline) return null

  return (
    <div
      role="status"
      data-testid="connection-banner"
      className="flex items-center justify-center gap-2 bg-amber-50 px-4 py-1.5 text-sm text-amber-900"
    >
      <WifiOff className="h-4 w-4 shrink-0" aria-hidden="true" />
      <span>{OFFLINE_BANNER_TEXT}</span>
    </div>
  )
}
