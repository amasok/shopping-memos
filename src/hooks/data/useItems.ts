"use client"

import { useLiveQuery } from "dexie-react-hooks"
import { useCatalogSource } from "./useCatalogSource"
import { queryItems } from "./catalogQueries"

interface UseItemsOptions {
  groupId?: string
  tagIds?: string[]
  includePurchased?: boolean
  purchasedOnly?: boolean
  /** true なら、進行中のリストに入っている商品も除かない (タグに紐付く商品の数え上げ用。#263) */
  includeInActiveLists?: boolean
}

/**
 * アイテム一覧を取得するフック（#62 O7・O11）
 * ゲスト DB かユーザー DB から読む（作成日時の古い順。ユーザー DB は初回の同期が終わるまでは読み込み中）
 */
export function useItems(options: UseItemsOptions = {}) {
  const { groupId, tagIds, includePurchased = false, purchasedOnly = false, includeInActiveLists = false } = options
  const source = useCatalogSource()
  const { store, awaitingFirstSync, isAuthLoading, selectedGroupId } = source

  // 実際に使用するgroupId
  // 明示的にgroupIdが渡された場合（undefinedでも）はそれを使用
  // 渡されていない場合はコンテキストのselectedGroupIdを使用
  const effectiveGroupId = "groupId" in options ? groupId : selectedGroupId
  const tagKey = tagIds?.join(",") ?? ""

  // 端末の DB（ゲスト DB・ユーザー DB）のクエリ
  const localItems = useLiveQuery(
    async () => {
      if (!store) return undefined
      return queryItems(store.db, {
        groupId: effectiveGroupId,
        tagIds,
        includePurchased,
        purchasedOnly,
        includeInActiveLists,
      })
    },
    // tagIds は内容（tagKey）で比べる（配列は描画ごとに別のものになるため）
    [store, effectiveGroupId, tagKey, includePurchased, purchasedOnly, includeInActiveLists]
  )

  return {
    items: localItems ?? [],
    isLoading: localItems === undefined || awaitingFirstSync || isAuthLoading,
    error: null,
    refetch: async () => {}, // Dexieはリアクティブなのでrefetch不要
  }
}
