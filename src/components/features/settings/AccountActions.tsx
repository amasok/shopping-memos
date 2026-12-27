"use client"

import { useState } from "react"
import { useRouter } from "next/navigation"
import { LogOut, Mail, Pencil } from "lucide-react"
import { BottomSheet, Button } from "@/components/ui"
import { DisplayNameForm } from "@/components/auth/DisplayNameForm"
import { useAuth } from "@/contexts/AuthContext"
import { OnlineOnlyHint } from "@/components/features/sync/OnlineOnlyHint"
import { logoutFailedMessage, useLogoutFlow, type LogoutFailure } from "@/components/features/sync/LogoutConfirmDialog"
import { useOnlineOnly } from "@/hooks/useOnlineOnly"

/** アカウントの操作を押せないときの添え書きの id（設定画面のログアウトのボタンからも指す。#62 O9） */
export const ACCOUNT_ONLINE_ONLY_HINT_ID = "account-online-only-hint"

/**
 * 設定画面のアカウント欄の操作（#61 A4。承認済みの文言）
 *
 * - 表示名を変更: ボトムシートで入力する（初回の設定と同じ検証）
 * - すべての端末からログアウト: 確認の後に、この端末を含むすべてのセッションを無効にする。失敗したら知らせる。
 *   送っていない変更があれば件数を示して選ばせる（#62 O9 の D4）
 * - メールアドレスを変更: 専用の画面に移る（#462）
 * ローカルファーストでオフラインのときは、どれも押せない（#62 O9 の D6）
 */
export function AccountActions() {
  const { user, logoutAllDevices } = useAuth()
  const router = useRouter()
  const [isEditing, setIsEditing] = useState(false)
  const [logoutAllFailure, setLogoutAllFailure] = useState<LogoutFailure | null>(null)
  const onlineOnly = useOnlineOnly()
  // 送っていない変更があれば件数を示して選ばせる（#62 O9 の D4）。開いたあとにオフラインになったら閉じる（D6）
  const logoutAllFlow = useLogoutFlow({
    title: "すべての端末からログアウト",
    message: "すべての端末からログアウトしますか？この端末も含めて、もう一度メールのコードでログインが必要になります",
    confirmLabel: "ログアウトする",
    disabled: onlineOnly.disabled,
    onLogout: (options) => logoutAllDevices(options),
    onError: setLogoutAllFailure,
  })
  const describedBy = onlineOnly.disabled ? ACCOUNT_ONLINE_ONLY_HINT_ID : undefined

  return (
    <>
      <OnlineOnlyHint id={ACCOUNT_ONLINE_ONLY_HINT_ID} hint={onlineOnly.hint} className="mt-4" />
      <Button
        variant="secondary"
        className="mt-4 w-full"
        data-testid="change-display-name-button"
        disabled={onlineOnly.disabled}
        aria-describedby={describedBy}
        onClick={() => setIsEditing(true)}
      >
        <Pencil className="mr-2 h-5 w-5" />
        表示名を変更
      </Button>
      <Button
        variant="secondary"
        className="mt-2 w-full"
        data-testid="change-email-button"
        disabled={onlineOnly.disabled}
        aria-describedby={describedBy}
        onClick={() => router.push("/settings/change-email")}
      >
        <Mail className="mr-2 h-5 w-5" />
        メールアドレスを変更
      </Button>
      <Button
        variant="ghost"
        className="mt-2 w-full text-red-600 hover:bg-red-50 hover:text-red-700"
        data-testid="logout-all-devices-button"
        disabled={onlineOnly.disabled || logoutAllFlow.pending}
        aria-describedby={describedBy}
        onClick={() => {
          setLogoutAllFailure(null)
          void logoutAllFlow.start()
        }}
      >
        <LogOut className="mr-2 h-5 w-5" />
        すべての端末からログアウト
      </Button>
      {logoutAllFailure && (
        <p role="alert" className="mt-2 text-sm text-red-600" data-testid="logout-all-devices-error">
          {logoutFailedMessage(logoutAllFailure)}
        </p>
      )}

      {/* 開いたあとにオフラインになったら閉じる（送れないため。#62 O9 の D6） */}
      <BottomSheet isOpen={isEditing && !onlineOnly.disabled} onClose={() => setIsEditing(false)} title="表示名を変更">
        {isEditing && !onlineOnly.disabled && (
          <DisplayNameForm initialName={user?.name ?? ""} submitLabel="保存" onSaved={() => setIsEditing(false)} />
        )}
      </BottomSheet>

      {logoutAllFlow.dialogs}
    </>
  )
}
