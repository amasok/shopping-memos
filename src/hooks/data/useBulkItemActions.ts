"use client"

import { useCallback, useRef, useState } from "react"
import { trpc } from "@/infrastructure/trpc/client"
import { REQUEST_LIMITS } from "@/shared/schemas/limits"
import { mapItemTagIds, planTagMapping, type TagRef } from "@/modules/catalog/domain/services/tagMapping"
import { submitInOrder } from "@/lib/submitInOrder"
import { useCatalogSource } from "./useCatalogSource"
import { useItemMutations } from "./useItemMutations"
import { useListMutations } from "./useListMutations"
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

export interface AddToListResult {
  /** リストに足せた商品の ID（送った順） */
  done: string[]
  /** 途中で失敗したか（失敗したところで止め、残りは送らない） */
  failed: boolean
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
 * - リストへの追加（#293）は、リストの詳細の追加と同じく失敗したところで止め、足せた商品を返す
 * - グループの移動の作成には、クライアントで採番した ID を渡す。元の商品を消せるまで同じ ID を使い回し、
 *   作成のレスポンスだけが届かなかったあとの押し直しでも、移動先に二重に作らない（#277）
 */
export function useBulkItemActions() {
  const source = useCatalogSource()
  const { createItem, updateItem, deleteItem } = useItemMutations()
  const { createTag } = useTagMutations()
  const { addItemToList } = useListMutations()
  const utils = trpc.useUtils()
  const running = useRef(false)
  // 移動元の商品と移動先ごとの、移動先に作る商品の ID（#277。元を消せたら外す）
  // メモリに持つだけなので、二重にしないのはこのフックが同じ画面に残っている間だけ（再読み込み・画面の移動で消える）
  const moveIds = useRef(new Map<string, string>())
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

  /**
   * 使用済みの ID（CONFLICT）で作成が断られたとき、前の試みで移動先にもうできているかを確かめる（#277）
   * - created: 移動先のスコープにあって読める（前の試みのレスポンスだけが届かなかった）
   * - taken: 読めない・ほかのスコープにある（ほかの人・ほかのスコープの ID なので移さない。次は別の ID で作る）
   * - unknown: 確かめられなかった（次も同じ ID で試す）
   */
  const checkExisting = useCallback(
    async (id: string, groupId: string | undefined): Promise<"created" | "taken" | "unknown"> => {
      try {
        const existing = await utils.catalog.getItem.fetch({ id }, { staleTime: 0 })
        return (existing.groupId ?? undefined) === groupId ? "created" : "taken"
      } catch (error) {
        console.error("Failed to read the item created by the previous move:", error)
        const code = errorCode(error)
        return code === "NOT_FOUND" || code === "FORBIDDEN" ? "taken" : "unknown"
      }
    },
    [utils]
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
          const moveKey = `${item.id}\u0000${targetGroupId ?? ""}`
          const id = moveIds.current.get(moveKey) ?? crypto.randomUUID()
          moveIds.current.set(moveKey, id)
          try {
            await createItem({
              id,
              name: item.name,
              quantity: item.quantity,
              memo: item.memo,
              tagIds: mapped.tagIds,
              groupId: targetGroupId,
            })
          } catch (error) {
            // 前の試みでもうできていれば（レスポンスだけが届かなかった）、作り直さずに元を消す
            const existing = errorCode(error) === "CONFLICT" ? await checkExisting(id, targetGroupId) : "unknown"
            if (existing !== "created") {
              if (existing === "taken") moveIds.current.delete(moveKey)
              failed += 1
              console.error("Failed to create item in the target:", error)
              continue
            }
          }
          try {
            await deleteItem(item.id)
            moveIds.current.delete(moveKey)
          } catch (error) {
            leftBehind += 1
            console.error("Failed to delete the moved item:", error)
          }
        }
        return { failed, leftBehind }
      }),
    [exclusive, fetchTargetTags, createTag, createItem, deleteItem, checkExisting]
  )

  return {
    deleteItems,
    addTags,
    moveItems,
    addToList,
    /** グループの移動を出してよいか（サーバーファーストだけ。catalog「商品を選ぶモード」） */
    canMove,
    isRunning,
  }
}

/** tRPC のエラーのコード（CONFLICT・NOT_FOUND など）。tRPC のエラーでなければ undefined */
function errorCode(error: unknown): string | undefined {
  return (error as { data?: { code?: string } } | null)?.data?.code
}
