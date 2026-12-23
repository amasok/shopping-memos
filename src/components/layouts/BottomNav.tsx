"use client"

import { RequestBadge } from "@/components/features/groups/RequestBadge"
import { cn } from "@/lib/utils"
import { useLists } from "@/hooks/data"
import { ClipboardList, History, Home, Settings } from "lucide-react"
import Link from "next/link"
import { usePathname } from "next/navigation"

interface NavItem {
  href: string
  icon: React.ReactNode
  label: string
  showBadge?: boolean
}

export function BottomNav() {
  const pathname = usePathname()

  // 進行中のリスト数を取得する。
  // リスト画面 (src/app/lists/page.tsx) と同じく、選んでいるグループ (または個人) だけを数える。
  // 全グループを数えると、バッジは出るのにリスト画面が空になる (#261)
  const { lists } = useLists({ status: "in_progress" })
  const activeListCount = lists.length

  const navItems: NavItem[] = [
    {
      href: "/",
      icon: <Home className="h-6 w-6" strokeWidth={2} />,
      label: "ホーム",
    },
    {
      href: "/lists",
      icon: <ClipboardList className="h-6 w-6" strokeWidth={2} />,
      label: "リスト",
      showBadge: (activeListCount ?? 0) > 0,
    },
    {
      href: "/history",
      icon: <History className="h-6 w-6" strokeWidth={2} />,
      label: "履歴",
    },
    {
      href: "/settings",
      icon: <Settings className="h-6 w-6" strokeWidth={2} />,
      label: "設定",
    },
  ]

  return (
    <nav
      className="fixed bottom-0 left-0 right-0 z-10 border-t border-gray-200 bg-white/95 pb-[env(safe-area-inset-bottom)] backdrop-blur-sm"
      data-testid="bottom-nav"
    >
      <div className="mx-auto max-w-lg">
        <ul className="flex items-center justify-around">
          {navItems.map((item) => {
            const isActive = pathname === item.href
            return (
              <li key={item.href}>
                <Link
                  href={item.href}
                  className={cn(
                    "relative flex min-h-[56px] min-w-[64px] flex-col items-center justify-center gap-1 px-3 py-2",
                    "rounded-xl transition-[color,background-color,transform] active:scale-95 active:bg-gray-100",
                    "focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--theme-primary)]",
                    isActive
                      ? "text-[var(--theme-primary)]"
                      : "text-gray-400 hover:text-gray-600"
                  )}
                  aria-current={isActive ? "page" : undefined}
                  data-testid={`nav-${item.href === "/" ? "home" : item.href.slice(1)}`}
                >
                  <span className="relative">
                    {item.icon}
                    {item.showBadge && (
                      <span
                        className="absolute -right-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full text-[10px] font-bold text-white"
                        style={{ backgroundColor: "var(--theme-accent)" }}
                        data-testid="nav-lists-badge"
                      >
                        {activeListCount}
                      </span>
                    )}
                    {/* グループの画面には、設定から行く（#300） */}
                    {item.href === "/settings" && (
                      <RequestBadge className="absolute -right-1 -top-1 h-4 min-w-4 text-[10px]" />
                    )}
                  </span>
                  <span className="text-xs font-semibold">{item.label}</span>
                </Link>
              </li>
            )
          })}
        </ul>
      </div>
    </nav>
  )
}
