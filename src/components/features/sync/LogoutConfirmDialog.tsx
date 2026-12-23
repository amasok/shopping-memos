"use client"

import { useEffect, useRef, useState } from "react"
import { Button, ConfirmDialog } from "@/components/ui"
import { useAuth, type LogoutOptions } from "@/contexts/AuthContext"
import { useSync } from "@/contexts/SyncContext"
import { readResetCopyView } from "@/infrastructure/sync/resetCopy"
import {
  countQueue,
  hasResetCopy,
  ResetCopyLeftError,
  UnsentChangesError,
  UserDbTimeoutError,
  withinUserDbTimeout,
} from "@/lib/auth/deviceCleanup"
import { cn } from "@/lib/utils"

export const RESET_COPY_TITLE = "作り直しの待ちのデータがあります"
export const RESET_COPY_MESSAGE = "作り直しの待ちのデータがこの端末にあります。ログアウトすると消え、戻せません"
export const UNSENT_TITLE = "送っていない変更があります"
export const unsentMessage = (count: number) => `送っていない変更が ${count} 件あります。ログアウトすると失われます。`
export const remainingMessage = (count: number) => `送れなかった変更が ${count} 件あります`

/** ログアウトできなかった理由。userDbTimeout は、端末の DB を期限までに読めなかった（#354） */
export type LogoutFailure = "userDbTimeout" | "other"

const failureOf = (error: unknown): LogoutFailure => (error instanceof UserDbTimeoutError ? "userDbTimeout" : "other")

/** ログアウトのボタンの下に出す文 */
export const logoutFailedMessage = (failure: LogoutFailure) =>
  failure === "userDbTimeout"
    ? "ログアウトできませんでした。ほかのタブとホーム画面のアプリを全部閉じて、開き直してください"
    : "ログアウトできませんでした。通信を確かめてもう一度お試しください"

interface LogoutConfirmDialogProps {
  isOpen: boolean
  /** ユーザー DB のキューの件数（1 以上） */
  count: number
  onClose: () => void
  /** logout か logoutAllDevices */
  onLogout: (options: LogoutOptions) => Promise<void>
  /** ログアウトに失敗したとき（サーバーのエラー・通信のエラー・端末の DB を読めない） */
  onError: (failure: LogoutFailure) => void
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
      onError(failureOf(error))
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
      } catch (error) {
        setRemaining(null)
        onClose()
        onError(failureOf(error))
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

/** 確かめたときに、個人の行の写しがなかった印（後から写しができたら、phase が違うので確かめ直す） */
const ONLY_GROUP_KEYS = "onlyGroupKeys"

interface LogoutFlowProps {
  /** 送っていない変更がないときの確認（今の ConfirmDialog の文言） */
  title: string
  message: string
  confirmLabel: string
  /** オフラインになったら閉じる（D6） */
  disabled: boolean
  onLogout: (options: LogoutOptions) => Promise<void>
  onError: (failure: LogoutFailure) => void
}

/**
 * ログアウトのボタンを押したあとの流れ（D4）。作り直しの待ちのデータがあれば、先に消えてよいかを確かめる（#299）。ユーザー DB のキューを直接数え、0 なら今の確認、1 以上なら LogoutConfirmDialog。
 * 端末の DB を期限までに読めなければ、ログアウトせずに onError で知らせる（#354）。
 * pending の間（確かめている間と、確認の後にログアウトが終わるまで）は、呼ぶ側がボタンを押せなくする
 */
export function useLogoutFlow({ title, message, confirmLabel, disabled, onLogout, onError }: LogoutFlowProps) {
  const { user } = useAuth()
  const [plainOpen, setPlainOpen] = useState(false)
  const [unsentCount, setUnsentCount] = useState<number | null>(null)
  const [copyOpen, setCopyOpen] = useState(false)
  /** 作り直しの待ちのデータが消えてよいと、この流れの中で確かめたときの、写しの状態 */
  const confirmedPhase = useRef<string | null>(null)
  const [pending, setPending] = useState(false)

  const whilePending = async (work: () => Promise<void>) => {
    setPending(true)
    try {
      await work()
    } finally {
      setPending(false)
    }
  }

  const logoutWith = async (options: LogoutOptions) => {
    try {
      if (user && confirmedPhase.current !== null) {
        const copy = await withinUserDbTimeout(readResetCopyView(user.id))
        // 確かめた後の同期で作り直しに気づき、未送信の変更などが写しに移ったら、確かめ直す
        if (copy && copy.phase !== confirmedPhase.current) throw new ResetCopyLeftError()
        await onLogout({ ...options, discardResetCopy: true })
      } else await onLogout(options)
    } catch (error) {
      if (!(error instanceof ResetCopyLeftError)) throw error
      setUnsentCount(null)
      setCopyOpen(true)
    }
  }

  const confirmCopy = async () => {
    try {
      // 個人の行の写しがなく、グループの鍵の写しだけがあるとき（#300）も、確かめたことを覚える
      confirmedPhase.current = user
        ? ((await withinUserDbTimeout(readResetCopyView(user.id)))?.phase ?? ONLY_GROUP_KEYS)
        : null
    } catch (error) {
      onError(failureOf(error))
      return
    }
    await confirmChanges()
  }

  const checkCopy = async () => {
    confirmedPhase.current = null
    try {
      if (user && (await withinUserDbTimeout(hasResetCopy(user.id)))) {
        setCopyOpen(true)
        return
      }
    } catch (error) {
      onError(failureOf(error))
      return
    }
    await confirmChanges()
  }

  const confirmChanges = async () => {
    let count = 0
    try {
      count = user ? await countQueue(user.id) : 0
    } catch (error) {
      // 数えられなければログアウトしない（変更があるかわからないまま捨てない）
      onError(failureOf(error))
      return
    }
    if (count > 0) setUnsentCount(count)
    else setPlainOpen(true)
  }

  const confirmPlain = () => {
    whilePending(() => logoutWith({ discard: false })).catch((error: unknown) => {
      // 確かめたあとに変更が増えた
      if (error instanceof UnsentChangesError) setUnsentCount(error.count)
      else onError(failureOf(error))
    })
  }

  const dialogs = (
    <>
      <ConfirmDialog
        isOpen={copyOpen && !disabled}
        onClose={() => setCopyOpen(false)}
        onConfirm={() => void whilePending(confirmCopy)}
        title={RESET_COPY_TITLE}
        message={RESET_COPY_MESSAGE}
        confirmLabel="消してログアウトに進む"
        cancelLabel="キャンセル"
        confirmVariant="danger"
      />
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
        onLogout={(options) => whilePending(() => logoutWith(options))}
        onError={onError}
      />
    </>
  )

  return { start: () => whilePending(checkCopy), pending, dialogs }
}
