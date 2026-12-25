import { cn } from "@/lib/utils"
import { BottomNav } from "./BottomNav"

export interface AppLayoutProps {
  children: React.ReactNode
  showBottomNav?: boolean
  /**
   * 右下に追加ボタン (FAB, 56px) を置く画面か。
   * true なら、一番下の項目やボタンが FAB に隠れないよう、FAB の分の下の余白を足す (#258)。
   * - 下のナビあり: FAB は 下のナビ + 1rem + 56px まで → 下のナビ + 5rem（#295 で下の safe-area を含めた）
   * - 下のナビなし: FAB は 1.5rem + 下の safe-area + 56px まで → pb-24 (96px)。
   *   この組み合わせは商品がないリストの詳細だけで、FAB に隠れる行がないので safe-area は足していない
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
  // 下のナビの高さ --bottom-nav-h は 4rem + 下の safe-area（globals.css。#295）
  if (hasFab) return showBottomNav ? "pb-[calc(var(--bottom-nav-h)+5rem)]" : "pb-24"
  return showBottomNav ? "pb-[var(--bottom-nav-h)]" : ""
}

export function AppLayout({
  children,
  showBottomNav = true,
  hasFab = false,
  hasBottomBar = false,
}: AppLayoutProps) {
  return (
    <div className="min-h-dvh bg-surface">
      {/* 中身だけを短くフェードインさせる（#295。下のナビは動かさない） */}
      {/* tabIndex は、シートを閉じたときに開いたボタンが消えていたら、フォーカスを移すため（BottomSheet） */}
      <main
        tabIndex={-1}
        className={cn("animate-app-fade-in focus:outline-none", mainPaddingClass(showBottomNav, hasFab, hasBottomBar))}
      >
        {children}
      </main>
      {showBottomNav && <BottomNav />}
    </div>
  )
}
