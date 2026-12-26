"use client"

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react"
import { useRouter } from "next/navigation"
import { useAuth } from "@/contexts/AuthContext"
import { useNotifications } from "@/contexts/NotificationsContext"
import {
  closeShownNotifications,
  disableDevicePush,
  enableDevicePush,
  inspectDevicePush,
  type DevicePush,
  type PushStatus,
} from "@/lib/push/pushSubscription"
import { NOTICES_PATH } from "@/lib/routes"
import { NOTICES_CHANGED_MESSAGE, OPEN_NOTICES_MESSAGE } from "@/lib/sw/pushMessages"

interface PushValue {
  status: PushStatus
  isBusy: boolean
  /** 押した処理の中で、何も待たずに呼ぶ（許可の画面が出る）。サーバーへの登録などに失敗したら false */
  enable: () => Promise<boolean>
  /** 失敗したら false */
  disable: () => Promise<boolean>
}

const PushContext = createContext<PushValue | null>(null)

/**
 * この端末のプッシュ通知（#376）。設定とホームの案内が同じ状態を見るので、ここで 1 つだけ持つ。
 * 起動とセッションの入れ替わりのたびに、端末の購読と登録を確かめ直す
 */
export function PushProvider({ children }: { children: ReactNode }) {
  const { user, sessionCreatedAt } = useAuth()
  const notifications = useNotifications()
  const userId = user?.id ?? null
  const canAsk = notifications?.canAsk ?? false
  const sessionTime = sessionCreatedAt?.getTime() ?? null

  const [device, setDevice] = useState<{ userId: string; push: DevicePush | null } | null>(null)
  const [isBusy, setIsBusy] = useState(false)

  useEffect(() => {
    if (userId === null || !canAsk) return
    let isCurrent = true
    const inspect = async () => {
      try {
        const push = await inspectDevicePush(userId)
        if (isCurrent) setDevice({ userId, push })
      } catch {
        // 次の起動か、つながり直したときに確かめ直す。エラーには送り先の URL が入りうるので、中身は出さない
        console.error("Failed to inspect the push subscription")
      }
    }
    void inspect()
    // 初めて開いた端末では、Service Worker が後から動き始める
    const container = navigator.serviceWorker as ServiceWorkerContainer | undefined
    container?.addEventListener("controllerchange", inspect)
    return () => {
      isCurrent = false
      container?.removeEventListener("controllerchange", inspect)
    }
  }, [userId, sessionTime, canAsk])

  useWorkerSignals()
  useClearShownNotifications()

  const push = device?.userId === userId ? device.push : null

  const change = useCallback(
    async (work: Promise<PushStatus | null>) => {
      setIsBusy(true)
      try {
        const status = await work
        if (status === null) return false
        // 待っている間に利用者が替わっていたら、その人の状態を変えない
        setDevice((current) =>
          current?.userId === userId && current.push ? { userId, push: { ...current.push, status } } : current
        )
        return true
      } catch {
        return false
      } finally {
        setIsBusy(false)
      }
    },
    [userId]
  )

  const value = useMemo<PushValue | null>(() => {
    if (userId === null || !push) return null
    return {
      status: push.status,
      isBusy,
      enable: async () => {
        if (!push.target) return false
        const isDone = await change(enableDevicePush(userId, push.target))
        // 登録に失敗したら購読を解いているので、オフとして出す
        if (!isDone) await change(Promise.resolve("off"))
        return isDone
      },
      disable: () => change(disableDevicePush(userId).then((isDone) => (isDone ? "off" : null))),
    }
  }, [userId, push, isBusy, change])

  return <PushContext.Provider value={value}>{children}</PushContext.Provider>
}

/**
 * まだ見ていないお知らせがなくなったら、通知欄に残った通知も閉じる。通知を押さずにアプリを開いて読むと、
 * 通知とアイコンの印が残るため。ほかの端末で見た後に開いたときも、読み直すたびに確かめる
 */
function useClearShownNotifications(): void {
  const notifications = useNotifications()
  const isAllSeen =
    notifications !== null &&
    notifications.canAsk &&
    notifications.notices !== undefined &&
    notifications.unreadCount === 0
  const checkedAt = notifications?.checkedAt ?? 0

  useEffect(() => {
    if (!isAllSeen) return
    // 読んだ後に届いた通知は残す（つながり直した直後は、前に読んだ答えのまま）。閉じられなくても、次に読んだときにやり直す
    closeShownNotifications(checkedAt).catch(() => console.error("Failed to close the shown notifications"))
  }, [isAllSeen, checkedAt])
}

/** Service Worker からの合図で、お知らせを読み直し、通知を押したときはお知らせの画面へ移る */
function useWorkerSignals(): void {
  const router = useRouter()
  const notifications = useNotifications()
  const canAsk = notifications?.canAsk ?? false
  const refetch = notifications?.refetch

  useEffect(() => {
    const container = navigator.serviceWorker as ServiceWorkerContainer | undefined
    if (!container) return
    const onMessage = (event: MessageEvent) => {
      const type = (event.data as { type?: unknown } | null)?.type
      if (type === NOTICES_CHANGED_MESSAGE && canAsk) void refetch?.()
      if (type === OPEN_NOTICES_MESSAGE) {
        event.ports[0]?.postMessage(true)
        router.push(NOTICES_PATH)
      }
    }
    container.addEventListener("message", onMessage)
    return () => container.removeEventListener("message", onMessage)
  }, [router, canAsk, refetch])
}

/** ログインしていない・この環境では使えない・まだ確かめている間は null */
export function usePush(): PushValue | null {
  return useContext(PushContext)
}
