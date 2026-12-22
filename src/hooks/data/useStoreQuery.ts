"use client"

import { useSyncExternalStore } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import type { LocalStore } from "@/infrastructure/local/repository"
import { KeyClosedError } from "@/modules/e2ee/application/client/e2eeSession"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"

const openDataKey = () => keyVault.getSnapshot().open?.dataKey ?? null
const noDataKey = () => null

/**
 * 端末の DB を見張って読む（store がなければ undefined = 読み込み中）。
 * 個人の行を読む鍵が閉じている間も undefined にし（解除の画面が出る）、鍵が開いたら読み直す（#299）
 */
export function useStoreQuery<T>(
  store: LocalStore | null,
  query: (store: LocalStore) => Promise<T>,
  deps: readonly unknown[]
): T | undefined {
  const dataKey = useSyncExternalStore(keyVault.subscribe, openDataKey, noDataKey)
  return useLiveQuery(async () => {
    if (!store) return undefined
    try {
      return await query(store)
    } catch (error) {
      if (error instanceof KeyClosedError) return undefined
      throw error
    }
  }, [store, dataKey, ...deps])
}
