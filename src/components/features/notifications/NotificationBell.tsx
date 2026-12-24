"use client"

import { Bell } from "lucide-react"
import Link from "next/link"
import { headerIconButtonClass } from "@/components/layouts/headerStyles"
import { useNotifications } from "@/contexts/NotificationsContext"
import { cn } from "@/lib/utils"

/** 印に出す件数の上限 */
const MAX_BADGE_COUNT = 9

/** タブの画面のヘッダーの右端に出すベル（#376）。ログインしていなければ何も出さない */
export function NotificationBell() {
  const notifications = useNotifications()
  if (!notifications) return null
  const { unreadCount } = notifications
  return (
    <Link
      href="/notifications"
      aria-label={unreadCount > 0 ? `お知らせ ${unreadCount} 件` : "お知らせ"}
      data-testid="notification-bell"
      // 右の余白（px-4）の中へ寄せて、幅 320px でも見出しの幅を残す
      className={cn(headerIconButtonClass, "relative -mr-2")}
    >
      <Bell className="h-5 w-5" aria-hidden="true" />
      {unreadCount > 0 && (
        <span
          aria-hidden="true"
          data-testid="notification-badge"
          className="absolute right-1 top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-white px-1 text-[10px] font-bold text-[var(--theme-bar)]"
        >
          {unreadCount > MAX_BADGE_COUNT ? `${MAX_BADGE_COUNT}+` : unreadCount}
        </span>
      )}
    </Link>
  )
}
