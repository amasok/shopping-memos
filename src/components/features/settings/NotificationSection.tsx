"use client"

import { useState } from "react"
import { Bell } from "lucide-react"
import { Button } from "@/components/ui"
import { OnlineOnlyHint } from "@/components/features/sync/OnlineOnlyHint"
import { usePush } from "@/contexts/PushContext"
import { useOnlineOnly } from "@/hooks/useOnlineOnly"
import type { PushStatus } from "@/lib/push/pushSubscription"

const HINT_ID = "notification-online-only-hint"

export const ENABLE_FAILED = "オンにできませんでした。もう一度お試しください"
const DISABLE_FAILED = "オフにできませんでした。もう一度お試しください"

const DESCRIPTIONS: Record<PushStatus, string> = {
  off: "アプリを閉じていても、この端末にお知らせを届けます。",
  on: "この端末に届きます。30 日アプリを開かないと止まります。",
  blocked:
    "ブラウザの設定で、通知が止められています。このサイトの通知を許可してから、もう一度開いてください。",
  "needs-install": "ホーム画面に追加したアプリから開くと、使えます。",
  unsupported: "このブラウザでは使えません。お知らせは、アプリの中で見られます。",
  outdated: "アプリを更新すると使えます。",
  stopped: "通知が止まっています。",
}

const ENABLE_LABELS: Partial<Record<PushStatus, string>> = { off: "オンにする", stopped: "もう一度オンにする" }

/** 設定画面の「通知」の欄（#376）。この端末だけのプッシュ通知をオンとオフにする。使えない環境では何も出さない */
export function NotificationSection() {
  const push = usePush()
  const onlineOnly = useOnlineOnly()
  const [error, setError] = useState<string | null>(null)
  if (!push) return null

  const { status, isBusy } = push
  const enableLabel = ENABLE_LABELS[status]
  const buttonProps = {
    className: "mt-3 w-full",
    disabled: onlineOnly.disabled || isBusy,
    "aria-describedby": onlineOnly.disabled ? HINT_ID : undefined,
  }
  const run = async (work: Promise<boolean>, failure: string) => {
    setError(null)
    if (!(await work)) setError(failure)
  }

  return (
    <div className="rounded-xl bg-card p-4 shadow-sm" data-testid="notification-section">
      <div className="flex items-center gap-2">
        <Bell className="h-5 w-5" style={{ color: "var(--theme-primary)" }} />
        <h2 className="font-semibold text-gray-900">通知</h2>
      </div>
      <p className="mt-3 text-sm leading-relaxed text-gray-600" role="status">
        {DESCRIPTIONS[status]}
      </p>
      {enableLabel && (
        <Button {...buttonProps} onClick={() => void run(push.enable(), ENABLE_FAILED)}>
          {enableLabel}
        </Button>
      )}
      {status === "on" && (
        <Button {...buttonProps} variant="secondary" onClick={() => void run(push.disable(), DISABLE_FAILED)}>
          オフにする
        </Button>
      )}
      <OnlineOnlyHint id={HINT_ID} hint={onlineOnly.hint} className="mt-2" />
      {error && (
        <p role="alert" className="mt-2 text-sm text-red-600">
          {error}
        </p>
      )}
    </div>
  )
}
