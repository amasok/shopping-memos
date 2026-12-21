"use client"

import { useLiveQuery } from "dexie-react-hooks"
import { useCatalogSource } from "./useCatalogSource"
import { queryListItems, queryLists } from "./shoppingQueries"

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
  const localLists = useLiveQuery(
    async () => {
      if (!store) return undefined
      return queryLists(store.db, { groupId: effectiveGroupId, status, includeCompleted, includeAllGroups })
    },
    [store, effectiveGroupId, status, includeCompleted, includeAllGroups]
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
  const localLists = useLiveQuery(
    async () => {
      if (!store) return undefined
      return queryLists(store.db, { groupId: effectiveGroupId, status, includeCompleted })
    },
    [store, effectiveGroupId, status, includeCompleted]
  )

  // ローカル（Dexie）クエリ - リストアイテム（該当グループのリストに紐づくもの）
  const localListItems = useLiveQuery(
    async () => {
      if (!store || !localLists) return undefined
      return queryListItems(store.db, localLists.map((list) => list.id))
    },
    [store, localLists]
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
  const localList = useLiveQuery(
    async () => {
      if (!store) return undefined
      return store.db.lists.get(listId)
    },
    [store, listId]
  )

  const localListItems = useLiveQuery(
    async () => {
      if (!store) return undefined
      return queryListItems(store.db, [listId])
    },
    [store, listId]
  )

  return {
    list: localList ?? null,
    items: localListItems ?? [],
    isLoading: localList === undefined || localListItems === undefined || awaitingFirstSync || isAuthLoading,
    error: null,
    refetch: async () => {},
  }
}
