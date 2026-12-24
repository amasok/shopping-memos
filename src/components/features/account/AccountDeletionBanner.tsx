"use client"

import { useAccountDeletion } from "@/contexts/AccountDeletionContext"
import { bannerText, DELETION_MESSAGES } from "./messages"

/**
 * 退会の申し込みがある間、どの画面でもヘッダーのバーの下に出す知らせ（#360）。
 * 他人に申し込まれたときに本人が気づけるよう、閉じるボタンは置かない
 */
export function AccountDeletionBanner() {
  const deletion = useAccountDeletion()
  if (!deletion?.isBannerShown || !deletion.status) return null
  return (
    <div data-testid="account-deletion-banner" className="border-b border-red-200 bg-red-50 text-red-900">
      <div className="mx-auto flex max-w-lg items-center gap-2 px-4 py-1.5 text-sm">
        <div className="min-w-0 flex-1 leading-snug">
          <p role="status">{bannerText(deletion.status.executeAfter, deletion.checkedAt)}</p>
          {deletion.isCancelFailed && (
            <p role="alert" className="mt-1 font-semibold">
              {DELETION_MESSAGES.cancelFailed}
            </p>
          )}
        </div>
        <button
          type="button"
          data-testid="account-deletion-cancel"
          className="min-h-[44px] shrink-0 rounded px-2 font-semibold underline disabled:opacity-50"
          disabled={deletion.isCancelling}
          onClick={() => void deletion.cancel()}
        >
          取り消す
        </button>
      </div>
    </div>
  )
}
