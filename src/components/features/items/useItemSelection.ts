"use client"

import { useCallback, useState } from "react"

interface UseItemSelectionOptions {
  /** 一覧に出ている商品の ID（絞り込みの後） */
  visibleIds: string[]
  /** 表示中のスコープ（グループ）。変わったら選んだ商品をすべて外す */
  scopeKey: string
  /** true の間（一括の操作の処理中）は、一覧から消えた商品を外さない */
  frozen?: boolean
}

/**
 * 「買いたいもの」の選ぶ状態（#256。catalog「商品を選ぶモード」）
 *
 * - 選んだ ID を選んだ順に持つ。1 件以上あれば選ぶモード
 * - 一覧にない ID は state そのものから外す（絞り込みを戻しても、また選ばれはしない）
 * - スコープが変わったら空にする
 */
export function useItemSelection({ visibleIds, scopeKey, frozen = false }: UseItemSelectionOptions) {
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const visibleKey = visibleIds.join("\n")
  const [prevScope, setPrevScope] = useState(scopeKey)
  const [prevVisibleKey, setPrevVisibleKey] = useState(visibleKey)

  // 描画中の state の更新（props の変化に合わせる）
  if (scopeKey !== prevScope) {
    setPrevScope(scopeKey)
    setPrevVisibleKey(visibleKey)
    if (selectedIds.length > 0) setSelectedIds([])
  } else if (!frozen && visibleKey !== prevVisibleKey) {
    setPrevVisibleKey(visibleKey)
    const visible = new Set(visibleIds)
    const kept = selectedIds.filter((id) => visible.has(id))
    if (kept.length !== selectedIds.length) setSelectedIds(kept)
  }

  const toggle = useCallback((id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((i) => i !== id) : [...prev, id]))
  }, [])

  const clear = useCallback(() => setSelectedIds([]), [])

  // 指定した商品を選んだ状態から外す（#293。リストに足せた商品を外し、押し直しで二重に足さない）
  const remove = useCallback((ids: string[]) => {
    if (ids.length === 0) return
    const removed = new Set(ids)
    setSelectedIds((prev) => {
      const next = prev.filter((id) => !removed.has(id))
      return next.length === prev.length ? prev : next
    })
  }, [])

  return {
    selectedIds,
    isSelecting: selectedIds.length > 0,
    isSelected: (id: string) => selectedIds.includes(id),
    toggle,
    clear,
    remove,
  }
}
