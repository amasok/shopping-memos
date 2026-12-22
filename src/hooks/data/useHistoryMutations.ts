"use client"

import { useCallback } from "react"
import * as shoppingRepository from "@/infrastructure/local/shoppingRepository"
import { requireStore, useCatalogSource } from "./useCatalogSource"

/**
 * 購入履歴の操作フック（#62 O8・O11）
 * 端末の DB のリポジトリ経由で書く
 *
 * 購入履歴 = purchasedAtが入っているリスト
 */
export function useHistoryMutations() {
  const source = useCatalogSource()

  // 履歴からリストに戻す
  const revertHistory = useCallback(
    async (historyId: string) => {
      const { revertedItemIds } = await shoppingRepository.revertHistory(requireStore(source), historyId)
      source.afterWrite()
      return { success: true, revertedItemIds }
    },
    [source]
  )

  // 履歴を削除（リストとアイテムも削除）
  const deleteHistory = useCallback(
    async (historyId: string) => {
      await shoppingRepository.deleteHistory(requireStore(source), historyId)
      source.afterWrite()
      return { success: true }
    },
    [source]
  )

  return {
    revertHistory,
    deleteHistory,
  }
}
