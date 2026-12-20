"use client"

import { useState } from "react"
import { LogIn, WifiOff } from "lucide-react"
import { ConfirmDialog } from "@/components/ui"
import { useAuth } from "@/contexts/AuthContext"
import { useSync } from "@/contexts/SyncContext"
import { useConnectivity } from "@/hooks/useConnectivity"

export const OFFLINE_BANNER_TEXT = "オフライン — 変更はこの端末に保存されます"
export const SESSION_EXPIRED_TEXT = "ログインの有効期限が切れました"

/**
 * ヘッダーのバーのすぐ下に出す知らせ（#62 O9 の D2・D5。offline-support.md の OfflineBanner）。
 *
 * - セッション切れ（モードに関わらない）: ログイン中に同期が 401 になった（useSync().sessionExpired）か、
 *   セッションがないと確かめたが前のユーザーの送っていない変更を残した（useAuth().expiredUserId）とき。
 *   再ログインのボタンを置く。後者（ゲストの表示）だけ、前の人のデータを捨てる「消す」も置く。数は出さない
 * - オフライン: ローカルファーストでログイン中（authenticated・offline）にオフラインのとき
 * 両方当たるときは、セッション切れの知らせだけを出す
 */
export function ConnectionBanner() {
  const { status, expiredUserId, login, discardExpiredUser } = useAuth()
  const { sessionExpired } = useSync()
  const { isOffline, isLocalMode } = useConnectivity()
  const [isConfirmingDiscard, setIsConfirmingDiscard] = useState(false)
  const signedIn = status === "authenticated" || status === "offline"

  const expiredWhileSignedIn = signedIn && sessionExpired
  const expiredAsGuest = !signedIn && !!expiredUserId
  if (expiredWhileSignedIn || expiredAsGuest) {
    return (
      <>
        <div
          role="status"
          data-testid="session-expired-banner"
          className="flex items-center justify-center gap-2 bg-amber-50 px-4 py-1.5 text-sm text-amber-900"
        >
          <span>{SESSION_EXPIRED_TEXT}</span>
          <button
            type="button"
            data-testid="session-expired-login"
            className="inline-flex min-h-[44px] items-center gap-1 rounded px-2 font-semibold underline"
            onClick={() => void login()}
          >
            <LogIn className="h-4 w-4" aria-hidden="true" />
            ログイン
          </button>
          {expiredAsGuest && (
            <button
              type="button"
              data-testid="session-expired-discard"
              className="inline-flex min-h-[44px] items-center rounded px-2 text-red-700 underline"
              onClick={() => setIsConfirmingDiscard(true)}
            >
              消す
            </button>
          )}
        </div>
        <ConfirmDialog
          isOpen={expiredAsGuest && isConfirmingDiscard}
          onClose={() => setIsConfirmingDiscard(false)}
          onConfirm={() => void discardExpiredUser()}
          title="送っていない変更を捨てますか"
          message="前にログインしていた人の、送っていない変更を捨てます。元に戻せません。"
          confirmLabel="捨てる"
          cancelLabel="キャンセル"
          confirmVariant="danger"
        />
      </>
    )
  }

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
