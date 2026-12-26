"use client"

import { Button } from "@/components/ui/Button"

interface UpdateAvailableToastProps {
  onUpdate: () => void
}

export function UpdateAvailableToast({ onUpdate }: UpdateAvailableToastProps) {
  return (
    // ボトムシートや確認の画面（z-50）の文を隠さないよう、それより下に出す。更新するまで消えないので、
    // ホームの「商品を追加」（右から 1rem、幅 3.5rem）を隠さないよう、右を空ける
    <div
      role="status"
      data-testid="update-available-toast"
      className="fixed left-4 right-[5.5rem] bottom-[calc(var(--bottom-nav-h)+1rem)] z-40 flex items-center justify-between gap-3 rounded-lg bg-gray-900 px-4 py-3 text-sm text-white shadow-lg"
    >
      <span>新しいバージョンがあります</span>
      <Button
        size="sm"
        className="shrink-0"
        onClick={onUpdate}
        data-testid="update-available-button"
      >
        更新
      </Button>
    </div>
  )
}
