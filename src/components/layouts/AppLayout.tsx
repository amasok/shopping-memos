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
  /**
   * 画面の下に固定したバー (リストの詳細の購入完了など。注記ありで約 6rem + safe area) を置く画面か (#262)。
   * 下のナビの無い画面だけで使う。FAB はバーの上 (7rem + safe area) に置くので、
   * - FAB あり: 7rem + 56px (3.5rem) = 10.5rem まで → 12rem + safe area
   * - FAB なし: バーの分 → 7rem + safe area
   */
  hasBottomBar?: boolean
}

function mainPaddingClass(showBottomNav: boolean, hasFab: boolean, hasBottomBar: boolean): string {
  if (hasBottomBar) {
    return hasFab ? "pb-[calc(12rem+env(safe-area-inset-bottom))]" : "pb-[calc(7rem+env(safe-area-inset-bottom))]"
  }
  if (hasFab) return showBottomNav ? "pb-36" : "pb-24"
  return showBottomNav ? "pb-16" : ""
}

export function AppLayout({
  children,
  showBottomNav = true,
  hasFab = false,
  hasBottomBar = false,
}: AppLayoutProps) {
  return (
    <div className="min-h-screen bg-surface">
      <main className={mainPaddingClass(showBottomNav, hasFab, hasBottomBar)}>{children}</main>
      {showBottomNav && <BottomNav />}
    </div>
  )
}
