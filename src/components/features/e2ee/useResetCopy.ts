"use client"

import { useCallback, useEffect, useState } from "react"
import {
  readResetCopyView,
  retireUserData,
  subscribeResetCopy,
  type ResetCopyView,
} from "@/infrastructure/sync/resetCopy"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { deviceKeys } from "@/modules/e2ee/infrastructure/deviceKeys"
import type { KeySet } from "./useE2eeApi"

/** この端末の作り直しの写し（なければ・読めなければ null）。ほかのタブの変更は、前に出たときに読み直す */
export function useResetCopy(userId: string | null): ResetCopyView | null {
  const [state, setState] = useState<{ userId: string; copy: ResetCopyView | null } | null>(null)
  useEffect(() => {
    if (userId === null) return
    let latest = 0
    const read = () => {
      const turn = ++latest
      readResetCopyView(userId).then(
        (copy) => {
          if (turn === latest) setState({ userId, copy })
        },
        () => {}
      )
    }
    const readIfVisible = () => {
      if (document.visibilityState === "visible") read()
    }
    read()
    const unsubscribe = subscribeResetCopy(read)
    document.addEventListener("visibilitychange", readIfVisible)
    return () => {
      latest = -1
      unsubscribe()
      document.removeEventListener("visibilitychange", readIfVisible)
    }
  }, [userId])
  return state !== null && state.userId === userId ? state.copy : null
}

/**
 * サーバーの鍵の世代を知ったら、端末に残った前の世代の個人の行を片づける（作り直しの後）。
 * 終わるまでは、鍵の準備や解除に進ませない（新しい鍵を置くと、前の行を読めたかがわからなくなるため）
 */
export function useRetiredData(
  userId: string | null,
  keySet: KeySet | null | undefined
): { status: "pending" | "done" | "failed"; retry: () => void } {
  const generation = keySet?.generation ?? null
  const [result, setResult] = useState<{ userId: string; generation: number; ok: boolean } | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (userId === null || generation === null) return
    let cancelled = false
    void (async () => {
      let ok = true
      try {
        // 端末に残した鍵を読み戻してから決める（読める行を、読めないものとして捨てないように）
        await deviceKeys.restore(userId, keyVault.epoch(userId))
        const key = deviceKeys.currentKey(userId)
        await retireUserData(userId, generation, key !== null && key.version < generation ? key : null)
      } catch {
        ok = false
      }
      if (!cancelled) setResult({ userId, generation, ok })
    })()
    return () => {
      cancelled = true
    }
  }, [userId, generation, attempt])
  const retry = useCallback(() => {
    setResult(null)
    setAttempt((n) => n + 1)
  }, [])
  if (generation === null) return { status: "done", retry }
  const current = result !== null && result.userId === userId && result.generation === generation ? result : null
  return { status: current === null ? "pending" : current.ok ? "done" : "failed", retry }
}
