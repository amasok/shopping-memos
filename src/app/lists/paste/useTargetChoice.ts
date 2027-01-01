"use client"

import { useState } from "react"
import type { AddTargets } from "@/hooks/data"

/** 追加先の「新しいリスト」（リストの ID は UUID なので重ならない） */
export const NEW_LIST = "new"

/**
 * 追加先の選択（#493。shopping「追加先を選ぶ」）。null は、選んでいない。
 * 初めの選択は、画面で 1 回と、利用者がグループを変えたときにだけ決める。その後にリストの一覧が変わっても、
 * 別のリストに変えない（選んだリストが消えたら、選んでいない状態に戻す）。
 * グループから外れたなど、利用者が変えていないのにスコープが替わったときも、選んでいない状態にする
 */
export function useTargetChoice(
  { scopeKey, lists, isLoading }: Pick<AddTargets, "scopeKey" | "lists" | "isLoading">,
  { isActive, isScopePicked }: { isActive: boolean; isScopePicked: boolean }
): [string | null, (value: string) => void] {
  const [choice, setChoice] = useState<{ scopeKey: string; value: string | null } | null>(null)
  const isCurrent = choice?.scopeKey === scopeKey

  if (isActive && !isLoading) {
    if (!isCurrent) {
      const initial = lists.length === 0 ? NEW_LIST : lists.length === 1 ? lists[0].id : null
      setChoice({ scopeKey, value: choice === null || isScopePicked ? initial : null })
    } else if (choice.value !== null && choice.value !== NEW_LIST && !lists.some((list) => list.id === choice.value)) {
      setChoice({ scopeKey, value: null })
    }
  }

  return [isCurrent ? choice.value : null, (value) => setChoice({ scopeKey, value })]
}
