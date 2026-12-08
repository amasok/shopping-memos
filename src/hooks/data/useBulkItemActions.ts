"use client"

import { useCallback, useRef, useState } from "react"
import { trpc } from "@/infrastructure/trpc/client"
import { REQUEST_LIMITS } from "@/shared/schemas/limits"
import { mapItemTagIds, planTagMapping, type TagRef } from "@/modules/catalog/domain/services/tagMapping"
import { useCatalogSource } from "./useCatalogSource"
import { useItemMutations } from "./useItemMutations"
import { useTagMutations } from "./useTagMutations"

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

export interface MoveResult extends BulkResult {
  /** 移動先にできたが、元の商品を消せなかった数 */
  leftBehind: number
}

export interface MoveOptions {
  /** 表示中のスコープのタグ（移動元のタグの名前を引く） */
  sourceTags: TagRef[]
  /** 移動先（個人なら undefined） */
  targetGroupId: string | undefined
}

/**
 * 選んだ商品の一括の操作（#256。catalog「選んだ商品の削除」「…のグループの移動」「…へのタグの一括付け」）
 *
 * - 今の 1 件ずつの操作を、選んだ順に 1 件ずつ await する（サーバーに一括の API は足さない）
 * - 商品ごとに失敗を捕まえて数え、残りを続ける。成功した分は取り消さない
 * - 同時に 1 つだけ走らせる。走っている間に呼ばれた操作は何もせず null を返す
 * - グループの移動はサーバーファーストのときだけ（canMove）
 */
export function useBulkItemActions() {
  const source = useCatalogSource()
  const { createItem, updateItem, deleteItem } = useItemMutations()
  const { createTag } = useTagMutations()
  const utils = trpc.useUtils()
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

  // 移動はサーバーファーストだけで出す（ローカルファーストでは作成が断られて削除だけが通りうる。design.md）
  const canMove = source.mode === "server"

  const fetchTargetTags = useCallback(
    async (groupId: string | undefined): Promise<TagRef[]> => {
      if (!canMove) throw new Error("グループの移動はサーバーファーストのときだけ")
      // キャッシュ（staleTime）を使わず、移動先の今のタグを読む（ほかのメンバーが作った・消したタグに合わせる）
      return utils.catalog.getTags.fetch({ groupId: groupId ?? null }, { staleTime: 0 })
    },
    [canMove, utils]
  )

  const moveItems = useCallback(
    (items: BulkItem[], { sourceTags, targetGroupId }: MoveOptions) =>
      exclusive(async (): Promise<MoveResult> => {
        let targetTags: TagRef[]
        try {
          targetTags = await fetchTargetTags(targetGroupId)
        } catch (error) {
          console.error("Failed to read tags of the target:", error)
          return { failed: items.length, leftBehind: 0 }
        }

        // 移動先に同じ名前のタグがなければ、名前ごとに 1 回だけ作る
        const plan = planTagMapping(
          items.flatMap((item) => item.tagIds),
          sourceTags,
          targetTags
        )
        const targetIdByName = new Map(plan.targetIdByName)
        for (const name of plan.missingNames) {
          try {
            const created = await createTag({ name, groupId: targetGroupId })
            targetIdByName.set(name, created.id)
          } catch (error) {
            // 作れなかった名前のタグを持つ商品は移さない
            console.error("Failed to create tag in the target:", error)
          }
        }

        let failed = 0
        let leftBehind = 0
        for (const item of items) {
          const mapped = mapItemTagIds(item.tagIds, plan.sourceNameById, targetIdByName)
          if (!mapped.ok) {
            failed += 1
            continue
          }
          // 先に移動先に作る。作れなければ元を消さない
          try {
            await createItem({
              name: item.name,
              quantity: item.quantity,
              memo: item.memo,
              tagIds: mapped.tagIds,
              groupId: targetGroupId,
            })
          } catch (error) {
            failed += 1
            console.error("Failed to create item in the target:", error)
            continue
          }
          try {
            await deleteItem(item.id)
          } catch (error) {
            leftBehind += 1
            console.error("Failed to delete the moved item:", error)
          }
        }
        return { failed, leftBehind }
      }),
    [exclusive, fetchTargetTags, createTag, createItem, deleteItem]
  )

  return {
    deleteItems,
    addTags,
    moveItems,
    /** グループの移動を出してよいか（サーバーファーストだけ。catalog「商品を選ぶモード」） */
    canMove,
    isRunning,
  }
}
