"use client"

import { Button } from "@/components/ui/Button"

interface UpdateAvailableToastProps {
  onUpdate: () => void
}

export function UpdateAvailableToast({ onUpdate }: UpdateAvailableToastProps) {
  return (
    // ボトムシートや確認の画面（z-50）の文を隠さないよう、それより下に出す
    <div
      role="status"
      data-testid="update-available-toast"
      className="fixed inset-x-4 bottom-[calc(var(--bottom-nav-h)+1rem)] z-40 flex items-center justify-between gap-3 rounded-lg bg-gray-900 px-4 py-3 text-sm text-white shadow-lg"
    >
      <span>新しいバージョンがあります</span>
      <Button
        size="sm"
        onClick={onUpdate}
        data-testid="update-available-button"
      >
        更新
      </Button>
    </div>
  )
}
