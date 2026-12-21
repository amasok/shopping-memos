"use client"

import { useLiveQuery } from "dexie-react-hooks"
import { useCatalogSource } from "./useCatalogSource"
import { queryHistory } from "./shoppingQueries"

export type { PurchaseHistoryWithItems } from "./shoppingQueries"

interface UseHistoryOptions {
  groupId?: string
  limit?: number
  offset?: number
}

/**
 * 購入履歴一覧を取得するフック（#62 O8・O11）
 * ゲスト DB かユーザー DB から読む（ユーザー DB は初回の同期が終わるまでは読み込み中）
 *
 * 購入履歴 = purchasedAtが入っているリスト（購入日時の新しい順）
 */
export function useHistory(options: UseHistoryOptions = {}) {
  const { groupId, limit, offset } = options
  const { store, awaitingFirstSync, isAuthLoading, selectedGroupId } = useCatalogSource()

  // 実際に使用するgroupId
  const effectiveGroupId = "groupId" in options ? groupId : selectedGroupId

  // 端末の DB（ゲスト DB・ユーザー DB）のクエリ
  const localHistory = useLiveQuery(
    async () => {
      if (!store) return undefined
      return queryHistory(store.db, { groupId: effectiveGroupId, limit, offset })
    },
    [store, effectiveGroupId, limit, offset]
  )

  return {
    history: localHistory ?? [],
    isLoading: localHistory === undefined || awaitingFirstSync || isAuthLoading,
    error: null,
    refetch: async () => {},
  }
}

