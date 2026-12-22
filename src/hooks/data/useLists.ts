"use client"

import { useCatalogSource } from "./useCatalogSource"
import { queryList, queryListItems, queryLists } from "./shoppingQueries"
import { useStoreQuery } from "./useStoreQuery"

interface UseListsOptions {
  groupId?: string
  status?: "in_progress" | "completed"
  includeCompleted?: boolean
  /** trueの場合、groupIdフィルタを無視して全リストを返す */
  includeAllGroups?: boolean
}

/**
 * 買い物リスト一覧を取得するフック（ゲスト DB かユーザー DB から読む）
 */
export function useLists(options: UseListsOptions = {}) {
  const { groupId, status, includeCompleted = false, includeAllGroups = false } = options
  const { store, awaitingFirstSync, isAuthLoading, selectedGroupId } = useCatalogSource()

  // 実際に使用するgroupId
  // 明示的にgroupIdが渡された場合（undefinedでも）はそれを使用
  // 渡されていない場合はコンテキストのselectedGroupIdを使用
  const effectiveGroupId = "groupId" in options ? groupId : selectedGroupId

  // ローカル（Dexie）クエリ
  const localLists = useStoreQuery(
    store,
    (reader) => queryLists(reader, { groupId: effectiveGroupId, status, includeCompleted, includeAllGroups }),
    [effectiveGroupId, status, includeCompleted, includeAllGroups]
  )

  return {
    lists: localLists ?? [],
    isLoading: localLists === undefined || awaitingFirstSync || isAuthLoading,
    error: null,
    refetch: async () => {},
  }
}

interface UseListsWithItemsOptions {
  groupId?: string
  status?: "in_progress" | "completed"
  includeCompleted?: boolean
}

/**
 * 買い物リスト一覧とリストアイテムを取得するフック
 * ホームページでリスト内のアイテムを表示するために使用
 */
export function useListsWithItems(options: UseListsWithItemsOptions = {}) {
  const { status, includeCompleted = false } = options
  const { store, awaitingFirstSync, isAuthLoading, selectedGroupId } = useCatalogSource()

  // 実際に使用するgroupId
  const effectiveGroupId = "groupId" in options ? options.groupId : selectedGroupId

  // ローカル（Dexie）クエリ - リスト
  const localLists = useStoreQuery(
    store,
    (reader) => queryLists(reader, { groupId: effectiveGroupId, status, includeCompleted }),
    [effectiveGroupId, status, includeCompleted]
  )

  // ローカル（Dexie）クエリ - リストアイテム（該当グループのリストに紐づくもの）
  const localListItems = useStoreQuery(
    store,
    async (reader) => (localLists ? queryListItems(reader, localLists.map((list) => list.id)) : undefined),
    [localLists]
  )

  return {
    lists: localLists ?? [],
    listItems: localListItems ?? [],
    isLoading: localLists === undefined || localListItems === undefined || awaitingFirstSync || isAuthLoading,
    error: null,
    refetch: async () => {},
  }
}

interface UseListOptions {
  listId: string
}

/**
 * 買い物リスト詳細を取得するフック
 */
export function useList(options: UseListOptions) {
  const { listId } = options
  const { store, awaitingFirstSync, isAuthLoading } = useCatalogSource()

  // ローカル（Dexie）クエリ
  const localList = useStoreQuery(store, (reader) => queryList(reader, listId), [listId])
  const localListItems = useStoreQuery(store, (reader) => queryListItems(reader, [listId]), [listId])

  return {
    list: localList ?? null,
    items: localListItems ?? [],
    isLoading: localList === undefined || localListItems === undefined || awaitingFirstSync || isAuthLoading,
    error: null,
    refetch: async () => {},
  }
}
