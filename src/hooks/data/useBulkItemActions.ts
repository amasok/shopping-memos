"use client"

import { useCallback, useRef, useState } from "react"
import { REQUEST_LIMITS } from "@/shared/schemas/limits"
import { submitInOrder } from "@/lib/submitInOrder"
import { useItemMutations } from "./useItemMutations"
import { useListMutations } from "./useListMutations"

/** 一括の操作に渡す商品（表示中のスコープの商品） */
export interface BulkItem {
  id: string
  name: string
  quantity: number
  memo?: string
  tagIds: string[]
}

export interface BulkResult {
  /** 失敗した商品の数 */
  failed: number
}

export interface AddToListResult {
  /** リストに足せた商品の ID（送った順） */
  done: string[]
  /** 途中で失敗したか（失敗したところで止め、残りは送らない） */
  failed: boolean
}

/**
 * 選んだ商品の一括の操作（#256。catalog「選んだ商品の削除」「選んだ商品へのタグの一括付け」）
 *
 * - 今の 1 件ずつの操作を、選んだ順に 1 件ずつ await する（サーバーに一括の API は足さない）
 * - 商品ごとに失敗を捕まえて数え、残りを続ける。成功した分は取り消さない
 * - 同時に 1 つだけ走らせる。走っている間に呼ばれた操作は何もせず null を返す
 * - リストへの追加（#293）は、リストの詳細の追加と同じく失敗したところで止め、足せた商品を返す
 */
export function useBulkItemActions() {
  const { updateItem, deleteItem } = useItemMutations()
  const { addItemToList } = useListMutations()
  const running = useRef(false)
  const [isRunning, setIsRunning] = useState(false)

  const exclusive = useCallback(async <T,>(task: () => Promise<T>): Promise<T | null> => {
    if (running.current) return null
    running.current = true
    setIsRunning(true)
    try {
      return await task()
    } finally {
      running.current = false
      setIsRunning(false)
    }
  }, [])

  const deleteItems = useCallback(
    (ids: string[]) =>
      exclusive(async (): Promise<BulkResult> => {
        let failed = 0
        for (const id of ids) {
          try {
            await deleteItem(id)
          } catch (error) {
            failed += 1
            console.error("Failed to delete item:", error)
          }
        }
        return { failed }
      }),
    [exclusive, deleteItem]
  )

  const addTags = useCallback(
    (items: BulkItem[], tagIds: string[]) =>
      exclusive(async (): Promise<BulkResult> => {
        let failed = 0
        for (const item of items) {
          const added = [...new Set(tagIds)].filter((tagId) => !item.tagIds.includes(tagId))
          // もうついているタグは重ねず、変わらない商品は書かない
          if (added.length === 0) continue
          const next = [...item.tagIds, ...added]
          // 上限を超える商品は書かない（サーバーも同期も断るため）
          if (next.length > REQUEST_LIMITS.tagIds) {
            failed += 1
            continue
          }
          try {
            // 名前・数量・メモは渡さない（変えない）
            await updateItem({ id: item.id, tagIds: next })
          } catch (error) {
            failed += 1
            console.error("Failed to tag item:", error)
          }
        }
        return { failed }
      }),
    [exclusive, updateItem]
  )

  const addToList = useCallback(
    (listId: string, itemIds: string[]) =>
      exclusive(async (): Promise<AddToListResult> => {
        const result = await submitInOrder(itemIds, (itemId) => addItemToList({ listId, itemId }))
        if (result.failed) console.error("Failed to add item to list:", result.error)
        return { done: result.done, failed: result.failed }
      }),
    [exclusive, addItemToList]
  )

  return {
    deleteItems,
    addTags,
    addToList,
    isRunning,
  }
}

