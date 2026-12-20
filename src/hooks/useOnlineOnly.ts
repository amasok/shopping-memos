"use client"

import { useConnectivity } from "./useConnectivity"

export const ONLINE_ONLY_HINT = "オンラインのときに使えます"

/**
 * サーバーに直接送る操作（グループ・アカウント）を押せなくするか（#62 O9 の D6）。
 * ローカルファーストでオフラインのときだけ disabled。ゲストとサーバーファーストは今のまま
 */
export function useOnlineOnly(): { disabled: boolean; hint: string | null } {
  const { isOffline, isLocalMode } = useConnectivity()
  const disabled = isLocalMode && isOffline
  return { disabled, hint: disabled ? ONLINE_ONLY_HINT : null }
}
