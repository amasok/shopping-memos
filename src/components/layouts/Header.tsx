"use client"

import { ArrowLeft } from "lucide-react"
import { AccountDeletionBanner } from "@/components/features/account/AccountDeletionBanner"
import { NotificationBell } from "@/components/features/notifications/NotificationBell"
import { ConnectionBanner } from "@/components/features/sync/ConnectionBanner"
import { headerIconButtonClass, headerShellClass } from "./headerStyles"
import Link from "next/link"
import { useRouter } from "next/navigation"

export interface HeaderProps {
  title: string
  showBackButton?: boolean
  backHref?: string
  /** 白い文字で描く前提のボタンなど */
  rightAction?: React.ReactNode
}

/**
 * 画面の上のヘッダー（#295）。
 * - タブの画面（showBackButton なし）: 見出しを左に大きく、右端にお知らせのベル（ログイン中だけ。#376）
 * - 下の画面（showBackButton あり）: 左に戻る、中央に見出し、右に rightAction（左右は同じ幅の列）
 * - どちらも、バーの下にオフラインの知らせ（ConnectionBanner。#62 O9）と、退会の申し込みの知らせ（AccountDeletionBanner。#360）
 */
export function Header({
  title,
  showBackButton = false,
  backHref,
  rightAction,
}: HeaderProps) {
  const router = useRouter()

  const handleBack = () => {
    if (backHref) {
      router.push(backHref)
    } else {
      router.back()
    }
  }

  if (!showBackButton) {
    return (
      <header className={headerShellClass}>
        <div className="mx-auto flex h-14 max-w-lg items-center justify-between gap-3 px-4">
          <h1 className="truncate text-xl font-bold text-white">{title}</h1>
          {rightAction ? (
            <div className="flex shrink-0 items-center">
              {rightAction}
              <NotificationBell />
            </div>
          ) : (
            <NotificationBell />
          )}
        </div>
        <ConnectionBanner />
        <AccountDeletionBanner />
      </header>
    )
  }

  const backIcon = <ArrowLeft className="h-5 w-5" strokeWidth={2.5} />

  return (
    <header className={headerShellClass}>
      <div className="mx-auto grid h-14 max-w-lg grid-cols-[1fr_auto_1fr] items-center gap-2 px-2">
        <div className="flex items-center justify-start">
          {backHref ? (
            <Link href={backHref} className={headerIconButtonClass} aria-label="戻る">
              {backIcon}
            </Link>
          ) : (
            <button type="button" onClick={handleBack} className={headerIconButtonClass} aria-label="戻る">
              {backIcon}
            </button>
          )}
        </div>
        {/* 最大幅は画面の 60% と、中身の幅（max-w-lg）から左右の列を引いた 20rem の小さいほう */}
        <h1 className="max-w-[min(60vw,20rem)] truncate text-center text-lg font-bold text-white">{title}</h1>
        <div className="flex items-center justify-end">{rightAction}</div>
      </div>
      <ConnectionBanner />
      <AccountDeletionBanner />
    </header>
  )
}
