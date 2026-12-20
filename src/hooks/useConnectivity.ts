"use client"

import { useAuth } from "@/contexts/AuthContext"
import { useDataMerge } from "@/contexts/DataMergeContext"
import { useSync } from "@/contexts/SyncContext"
import { resolveCatalogMode } from "@/hooks/data/useCatalogSource"
import { isLocalFirstEnabled } from "@/lib/featureFlags"
import { useOnlineStatus } from "./useOnlineStatus"

export interface Connectivity {
  /**
   * オフラインか（#62 O9 の D5）: navigator.onLine が false、同期の直近の通信が通信のエラー、
   * セッションが "offline" のどれか。navigator.onLine だけでは決めない（キャプティブポータルなど）
   */
  isOffline: boolean
  /** ローカルファーストでログイン中か（useCatalogSource の mode が "local"）。オフラインの表示はこのときだけ */
  isLocalMode: boolean
}

export function useConnectivity(): Connectivity {
  const browserOnline = useOnlineStatus()
  const { isOnline: syncOnline } = useSync()
  const { user, status } = useAuth()
  const { isMergeCompleted } = useDataMerge()
  const mode = resolveCatalogMode({ isLoggedIn: !!user, isMergeCompleted, localFirst: isLocalFirstEnabled() })
  return {
    isOffline: !browserOnline || !syncOnline || status === "offline",
    isLocalMode: mode === "local",
  }
}
