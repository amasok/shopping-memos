"use client"

import { useState } from "react"
import { BottomSheet } from "@/components/ui/BottomSheet"
import { Button } from "@/components/ui/Button"
import { dormantPurgeMessages } from "./messages"

/** 見たことを覚える localStorage のキー（端末ごと・ユーザーごと。ログアウトでは消さない） */
export function dormantPolicySeenKey(userId: string): string {
  return `dormant-policy-seen:${userId}`
}

function wasSeen(userId: string): boolean {
  try {
    return localStorage.getItem(dormantPolicySeenKey(userId)) !== null
  } catch {
    return false
  }
}

/** 使わないまま期限を過ぎると、暗号化されていない個人のデータを消すことを、1 回だけ知らせる（#299 の段階 6） */
export function DormantPolicyNotice({ userId, days }: { userId: string; days: number }) {
  const [isOpen, setIsOpen] = useState(() => !wasSeen(userId))
  const messages = dormantPurgeMessages(days)

  function close() {
    try {
      localStorage.setItem(dormantPolicySeenKey(userId), new Date().toISOString())
    } catch {
      // 保存できない端末では、この画面で閉じるだけにする
    }
    setIsOpen(false)
  }

  return (
    <BottomSheet isOpen={isOpen} onClose={close} title="長く使わないときのデータについて">
      <div className="space-y-4 text-sm leading-relaxed text-gray-700" data-testid="dormant-policy-notice">
        <p>{messages.rule}。</p>
        <p>{messages.notice}。</p>
        <p>{messages.kept}。</p>
        <Button size="lg" className="w-full" onClick={close} data-testid="dormant-policy-close">
          閉じる
        </Button>
      </div>
    </BottomSheet>
  )
}
