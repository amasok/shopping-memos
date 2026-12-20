import { cn } from "@/lib/utils"

/**
 * ヘッダーの見た目（#295）。Header と、独自のヘッダーを持つ画面（リストの詳細・グループの詳細）で共有する。
 * Header をモックするテストでも値が入るよう、別のモジュールに置く
 */

/** 外枠: テーマの色・ステータスバーの裏から続く・上の safe-area・下線なし */
export const headerShellClass =
  "sticky top-0 z-10 bg-[var(--theme-bar)] pt-[env(safe-area-inset-top)] text-white"

/** 丸いボタン（戻る・メニュー）: 44×44px、押したときの反応、キーボードのときだけのリング */
export const headerIconButtonClass = cn(
  "flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-white",
  "transition-colors hover:bg-white/10 active:bg-white/20",
  "focus:outline-none focus-visible:ring-2 focus-visible:ring-white"
)
