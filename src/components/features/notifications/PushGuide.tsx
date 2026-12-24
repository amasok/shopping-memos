"use client"

import { useState } from "react"
import { Button } from "@/components/ui"
import { ENABLE_FAILED } from "@/components/features/settings/NotificationSection"
import { usePush } from "@/contexts/PushContext"
import { useToast } from "@/contexts/ToastContext"
import { useOnlineOnly } from "@/hooks/useOnlineOnly"

/** 案内に答えた印（端末ごと） */
export const PUSH_GUIDE_KEY = "push-guide-answered"

function isAnswered(): boolean {
  try {
    return localStorage.getItem(PUSH_GUIDE_KEY) !== null
  } catch {
    // 答えを残せない端末では、毎回出してしまうので出さない
    return true
  }
}

/** ホームのお知らせの下に、プッシュ通知の案内を出す（#376）。まだ許可を決めていない端末で、答えるまでの 1 度だけ */
export function PushGuide() {
  const push = usePush()
  const { showError } = useToast()
  const onlineOnly = useOnlineOnly()
  const [isClosed, setIsClosed] = useState(false)
  if (push?.status !== "off" || onlineOnly.disabled || isClosed) return null
  // push があるのは端末を調べ終えた後なので、サーバーの描画では読まない
  if (Notification.permission !== "default" || isAnswered()) return null

  const close = () => {
    setIsClosed(true)
    try {
      localStorage.setItem(PUSH_GUIDE_KEY, "1")
    } catch {
      // この画面の間は閉じたままにする
    }
  }
  const handleEnable = async () => {
    // 許可の画面は、押した処理の中で求める
    const enabling = push.enable()
    close()
    if (!(await enabling)) showError(ENABLE_FAILED)
  }

  return (
    <div className="mt-2 rounded-xl bg-card p-4 shadow-sm" data-testid="push-guide">
      <p className="text-sm text-gray-900">アプリを閉じていても受け取れます</p>
      <div className="mt-3 flex gap-2">
        <Button className="flex-1" onClick={() => void handleEnable()}>
          オンにする
        </Button>
        <Button className="flex-1" variant="ghost" onClick={close}>
          あとで
        </Button>
      </div>
    </div>
  )
}
