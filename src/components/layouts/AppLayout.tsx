import { BottomNav } from "./BottomNav"

export interface AppLayoutProps {
  children: React.ReactNode
  showBottomNav?: boolean
  /**
   * 右下に追加ボタン (FAB, 56px) を置く画面か。
   * true なら、一番下の項目やボタンが FAB に隠れないよう、FAB の分の下の余白を足す (#258)。
   * - 下のナビあり: FAB は bottom-20 (80px) + 56px = 136px まで → pb-36 (144px)
   * - 下のナビなし: FAB は bottom-6 (24px) + 56px = 80px まで → pb-24 (96px)
   */
  hasFab?: boolean
}

function mainPaddingClass(showBottomNav: boolean, hasFab: boolean): string {
  if (hasFab) return showBottomNav ? "pb-36" : "pb-24"
  return showBottomNav ? "pb-16" : ""
}

export function AppLayout({ children, showBottomNav = true, hasFab = false }: AppLayoutProps) {
  return (
    <div className="min-h-screen bg-surface">
      <main className={mainPaddingClass(showBottomNav, hasFab)}>{children}</main>
      {showBottomNav && <BottomNav />}
    </div>
  )
}
