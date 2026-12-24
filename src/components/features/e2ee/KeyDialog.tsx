"use client"

import { useEffect, useRef, type ReactNode } from "react"
import Link from "next/link"
import { AccountDeletionBanner } from "@/components/features/account/AccountDeletionBanner"

interface KeyDialogProps {
  title: string
  /** 右上の「あとで」「閉じる」と Esc。渡さなければ閉じられない（送信の途中など） */
  onClose?: () => void
  closeLabel?: string
  testId: string
  children: ReactNode
}

/** 暗号化の鍵の画面の枠。画面全体を覆い、後ろの画面には触れさせない */
export function KeyDialog({ title, onClose, closeLabel = "閉じる", testId, children }: KeyDialogProps) {
  const ref = useRef<HTMLDialogElement>(null)
  /** 画面を片づけるために閉じているところか */
  const closing = useRef(false)

  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    closing.current = false
    if (!dialog.open) dialog.showModal()
    const { overflow } = document.body.style
    document.body.style.overflow = "hidden"
    return () => {
      document.body.style.overflow = overflow
      closing.current = true
      dialog.close()
    }
  }, [])

  return (
    <dialog
      ref={ref}
      aria-label={title}
      data-testid={testId}
      className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none overflow-y-auto overscroll-contain bg-white p-0"
      // Esc では勝手に閉じず、画面の「あとで」と同じ手順を通す
      onCancel={(event) => {
        event.preventDefault()
        onClose?.()
      }}
      // Esc や「戻る」が続くと、ブラウザは preventDefault を無視して閉じる。まだ使っている画面なら開き直す
      onClose={() => {
        const dialog = ref.current
        if (!closing.current && dialog && !dialog.open) dialog.showModal()
      }}
    >
      <div className="mx-auto flex min-h-full w-full max-w-md flex-col px-5 pb-[calc(1.5rem+env(safe-area-inset-bottom))] pt-[calc(0.75rem+env(safe-area-inset-top))]">
        <div className="flex min-h-11 items-center justify-between gap-3">
          <p className="text-sm font-semibold text-gray-500">{title}</p>
          {onClose && (
            <button
              type="button"
              className="-mr-2 min-h-11 shrink-0 px-2 text-sm font-semibold text-gray-600"
              onClick={onClose}
              data-testid="key-dialog-close"
            >
              {closeLabel}
            </button>
          )}
        </div>
        {children}
        {/* 画面全体を覆ってヘッダーの知らせを隠すので、鍵をなくした人も取り消せるように、ここにも出す（#360）。
            見た目は一番上。開いたときに「取り消す」へ焦点が移らないよう、並びは最後に置く */}
        <div className="order-first">
          <AccountDeletionBanner />
        </div>
      </div>
    </dialog>
  )
}

/** 手順の見出し。手順が変わったら（key を変えて使う）見出しに焦点を移し、読み上げに伝える */
export function StepHeading({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    ref.current?.focus()
  }, [])
  return (
    <h2 ref={ref} tabIndex={-1} className="mt-4 text-xl font-bold leading-snug text-gray-900 focus:outline-none">
      {children}
    </h2>
  )
}

/** 手順の下に置くボタンの並び */
export function StepActions({ children }: { children: ReactNode }) {
  return <div className="mt-auto space-y-2 pt-6">{children}</div>
}

/** 閉じられない画面から設定へ行くリンク（ログアウトや作り直しができるように） */
export function SettingsLink({ testId, children }: { testId: string; children: ReactNode }) {
  return (
    <Link
      href="/settings"
      className="mt-2 flex min-h-11 items-center justify-center text-sm text-gray-600 underline"
      data-testid={testId}
    >
      {children}
    </Link>
  )
}

/** なくすと戻せないことの注意。ほかの文より目立たせる */
export function LossWarning({ children }: { children: ReactNode }) {
  return (
    <p
      className="mt-4 rounded-lg border-2 border-red-600 bg-red-50 p-3 text-base font-bold leading-relaxed text-red-800"
      data-testid="e2ee-loss-warning"
    >
      {children}
    </p>
  )
}

export function ErrorText({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="mt-3 text-sm font-semibold text-red-600" data-testid="e2ee-error">
      {children}
    </p>
  )
}
