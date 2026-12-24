"use client"

import { useCatalogSource } from "./useCatalogSource"
import { queryList, queryListItems, queryLists } from "./shoppingQueries"
import { isStoreLoading, useStoreQuery } from "./useStoreQuery"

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
  const source = useCatalogSource()
  const { store, selectedGroupId } = source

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
    isLoading: isStoreLoading(source, localLists),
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
  const source = useCatalogSource()
  const { store, selectedGroupId } = source

  // 実際に使用するgroupId
  const effectiveGroupId = "groupId" in options ? options.groupId : selectedGroupId

  // ローカル（Dexie）クエリ - リスト
  const localLists = useStoreQuery(
    store,
    (reader) => queryLists(reader, { groupId: effectiveGroupId, status, includeCompleted }),
    [effectiveGroupId, status, includeCompleted]
  )

  // ローカル（Dexie）クエリ - リストアイテム（該当グループのリストに紐づくもの。リストを読み終えるまでは読まない）
  const localListItems = useStoreQuery(
    localLists ? store : null,
    (reader) => queryListItems(reader, (localLists ?? []).map((list) => list.id)),
    [localLists]
  )

  return {
    lists: localLists ?? [],
    listItems: localListItems ?? [],
    isLoading: isStoreLoading(source, localLists, localListItems),
  }
}

interface UseListOptions {
  listId: string
}

/**
 * 買い物リスト詳細を取得するフック
 *
 * list が null で isLoading が false なら、リストは端末にない（「見つかりません」を出してよい。#388）。
 * ないと言い切れない間（取り込みの前・最初の同期の前・鍵が閉じている間）は、読み込み中にする
 */
export function useList(options: UseListOptions) {
  const { listId } = options
  const source = useCatalogSource()
  const { store, awaitingMerge } = source

  // ローカル（Dexie）クエリ
  const localList = useStoreQuery(
    store,
    async (reader) => {
      const list = await queryList(reader, listId)
      // 鍵が閉じていれば KeyClosedError になり、読み込み中のまま（解除の画面が出る）
      if (!list) reader.sealingKey?.()
      return list
    },
    [listId]
  )
  const localListItems = useStoreQuery(store, (reader) => queryListItems(reader, [listId]), [listId])

  return {
    list: localList ?? null,
    items: localListItems ?? [],
    isLoading: isStoreLoading(source, localList, localListItems) || (localList === null && awaitingMerge),
  }
}
