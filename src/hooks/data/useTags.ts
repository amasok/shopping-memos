"use client"

import { useLiveQuery } from "dexie-react-hooks"
import { useCatalogSource } from "./useCatalogSource"
import { queryTags } from "./catalogQueries"

interface UseTagsOptions {
  groupId?: string
}

/**
 * タグ一覧を取得するフック（#62 O7・O11）
 * ゲスト DB かユーザー DB から、名前の文字コードの順に読む（ユーザー DB は初回の同期が終わるまでは読み込み中）
 */
export function useTags(options: UseTagsOptions = {}) {
  const { groupId } = options
  const { store, awaitingFirstSync, isAuthLoading, selectedGroupId } = useCatalogSource()

  // 実際に使用するgroupId
  // 明示的にgroupIdが渡された場合（undefinedでも）はそれを使用
  // 渡されていない場合はコンテキストのselectedGroupIdを使用
  const effectiveGroupId = "groupId" in options ? groupId : selectedGroupId

  // 端末の DB（ゲスト DB・ユーザー DB）のクエリ
  const localTags = useLiveQuery(
    async () => {
      if (!store) return undefined
      return queryTags(store.db, { groupId: effectiveGroupId })
    },
    [store, effectiveGroupId]
  )

  return {
    tags: localTags ?? [],
    isLoading: localTags === undefined || awaitingFirstSync || isAuthLoading,
    error: null,
    refetch: async () => {},
  }
}
