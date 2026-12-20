"use client"

import { useEffect, useRef } from "react"
import { useAuth } from "@/contexts/AuthContext"
import { useSync } from "@/contexts/SyncContext"

/**
 * "offline" の間に同期が成功したら、セッションを取り直す（#62 O9 の D1。描画はしない）。
 * 5xx やキャプティブポータルで navigator.onLine が true のまま "offline" に入ったとき、online イベントが来ないので、
 * 同期の成功（lastSyncAt が変わる）を通信が戻った印にする。SyncProvider の下に置く
 */
export function SessionRecovery() {
  const { status, refresh } = useAuth()
  const { lastSyncAt } = useSync()
  const seen = useRef<number | null>(null)
  const time = lastSyncAt?.getTime() ?? null

  useEffect(() => {
    const previous = seen.current
    seen.current = time
    if (status !== "offline" || time === null || time === previous) return
    void refresh()
  }, [status, time, refresh])

  return null
}
