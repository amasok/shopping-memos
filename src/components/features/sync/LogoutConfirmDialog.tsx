"use client"

import { useEffect, useRef, useState } from "react"
import { Button, ConfirmDialog } from "@/components/ui"
import { useAuth, type LogoutOptions } from "@/contexts/AuthContext"
import { useSync } from "@/contexts/SyncContext"
import { countQueue, UnsentChangesError } from "@/lib/auth/deviceCleanup"
import { cn } from "@/lib/utils"

export const UNSENT_TITLE = "送っていない変更があります"
export const unsentMessage = (count: number) => `送っていない変更が ${count} 件あります。ログアウトすると失われます。`
export const remainingMessage = (count: number) => `送れなかった変更が ${count} 件あります`

interface LogoutConfirmDialogProps {
  isOpen: boolean
  /** ユーザー DB のキューの件数（1 以上） */
  count: number
  onClose: () => void
  /** logout か logoutAllDevices */
  onLogout: (options: LogoutOptions) => Promise<void>
  /** ログアウトに失敗したとき（サーバーのエラー・通信のエラー） */
  onError: () => void
}

/**
 * 送っていない変更があるときのログアウトの確認（#62 O9 の D4）。
 * 「同期してからログアウト」（同期エンジンがあるときだけ）・「破棄してログアウト」・「キャンセル」を選ばせる
 */
export function LogoutConfirmDialog({ isOpen, count, onClose, onLogout, onError }: LogoutConfirmDialogProps) {
  const { user } = useAuth()
  const { engine, sync } = useSync()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [remaining, setRemaining] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (isOpen && !dialog.open) dialog.showModal()
    if (!isOpen && dialog.open) dialog.close()
  }, [isOpen])

  if (!isOpen) return null

  const close = () => {
    if (busy) return
    setRemaining(null)
    onClose()
  }

  const logoutWith = async (options: LogoutOptions) => {
    try {
      await onLogout(options)
    } catch (error) {
      // 確かめてからログアウトするまでに変更が増えた（同期してからログアウトのとき）
      if (error instanceof UnsentChangesError) {
        setRemaining(error.count)
        return
      }
      setRemaining(null)
      onClose()
      onError()
    }
  }

  const handleSyncThenLogout = async () => {
    if (!user) return
    setBusy(true)
    try {
      try {
        await sync()
      } catch (error) {
        // 送れなかった分は、下で数え直した件数で知らせる
        console.error("Sync before logout failed:", error)
      }
      let left: number
      try {
        left = await countQueue(user.id)
      } catch {
        setRemaining(null)
        onClose()
        onError()
        return
      }
      if (left > 0) {
        setRemaining(left)
        return
      }
      await logoutWith({ discard: false })
    } finally {
      setBusy(false)
    }
  }

  const handleDiscardThenLogout = async () => {
    setBusy(true)
    try {
      await logoutWith({ discard: true })
    } finally {
      setBusy(false)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      data-testid="logout-unsent-dialog"
      className={cn(
        "fixed inset-0 z-50 m-auto",
        "w-[calc(100%-2rem)] max-w-sm rounded-xl bg-white p-0 shadow-xl",
        "backdrop:bg-black/50"
      )}
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
    >
      <div className="p-6">
        <h2 className="text-lg font-semibold text-gray-900">{UNSENT_TITLE}</h2>
        <p className="mt-2 text-sm text-gray-600">{unsentMessage(count)}</p>
        {remaining !== null && (
          <p role="alert" className="mt-2 text-sm text-red-600" data-testid="logout-unsent-remaining">
            {remainingMessage(remaining)}
          </p>
        )}
      </div>
      <div className="flex flex-col gap-2 border-t border-gray-100 p-4">
        {engine && (
          <Button
            variant="primary"
            className="w-full"
            data-testid="logout-sync-then-logout"
            disabled={busy}
            onClick={() => void handleSyncThenLogout()}
          >
            同期してからログアウト
          </Button>
        )}
        <Button
          variant="ghost"
          className="w-full text-red-600 hover:bg-red-50 hover:text-red-700"
          data-testid="logout-discard-then-logout"
          disabled={busy}
          onClick={() => void handleDiscardThenLogout()}
        >
          破棄してログアウト
        </Button>
        <Button variant="ghost" className="w-full" disabled={busy} onClick={close}>
          キャンセル
        </Button>
      </div>
    </dialog>
  )
}

interface LogoutFlowProps {
  /** 送っていない変更がないときの確認（今の ConfirmDialog の文言） */
  title: string
  message: string
  confirmLabel: string
  /** オフラインになったら閉じる（D6） */
  disabled: boolean
  onLogout: (options: LogoutOptions) => Promise<void>
  onError: () => void
}

/**
 * ログアウトのボタンを押したあとの流れ（D4）。ユーザー DB のキューを直接数え、0 なら今の確認、1 以上なら LogoutConfirmDialog
 */
export function useLogoutFlow({ title, message, confirmLabel, disabled, onLogout, onError }: LogoutFlowProps) {
  const { user } = useAuth()
  const [plainOpen, setPlainOpen] = useState(false)
  const [unsentCount, setUnsentCount] = useState<number | null>(null)

  const start = async () => {
    let count = 0
    try {
      count = user ? await countQueue(user.id) : 0
    } catch {
      // 数えられなければログアウトしない（変更があるかわからないまま捨てない）
      onError()
      return
    }
    if (count > 0) setUnsentCount(count)
    else setPlainOpen(true)
  }

  const confirmPlain = () => {
    onLogout({ discard: false }).catch((error: unknown) => {
      // 確かめたあとに変更が増えた
      if (error instanceof UnsentChangesError) setUnsentCount(error.count)
      else onError()
    })
  }

  const dialogs = (
    <>
      <ConfirmDialog
        isOpen={plainOpen && !disabled}
        onClose={() => setPlainOpen(false)}
        onConfirm={confirmPlain}
        title={title}
        message={message}
        confirmLabel={confirmLabel}
        cancelLabel="キャンセル"
        confirmVariant="danger"
      />
      <LogoutConfirmDialog
        isOpen={unsentCount !== null && !disabled}
        count={unsentCount ?? 0}
        onClose={() => setUnsentCount(null)}
        onLogout={onLogout}
        onError={onError}
      />
    </>
  )

  return { start, dialogs }
}
