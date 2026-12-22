import { ListStatus, canTransition } from "../value-objects/ListStatus"
import type { ListStateValues } from "./listState"

/** 完了の計画に使うリストの商品。名前は使わない（サーバーは暗号化した名前を読めない。#299） */
export interface FinishEntry {
  id: string
  checked: boolean
}

export type FinishShoppingPlan =
  | {
      ok: true
      /** 完了後のリストの状態 */
      listState: ListStateValues
      /** リストから外す商品（未チェック）の ID */
      removeEntryIds: string[]
    }
  | { ok: false; reason: "not_in_progress" | "no_checked_items" }

/**
 * 買い物の完了の計画（#179・179b。specs/shopping「チェック済みの商品がある買い物の完了」「チェック 0 件の完了」）
 *
 * - 進行中のリストだけ完了できる（in_progress → completed の一方通行。canTransition）
 * - チェック済みの商品が 0 件なら完了しない（no_checked_items。画面は確認ダイアログでリストの削除を選ばせる）
 * - 未チェックの商品をリストから外す。購入済みにするカタログの商品は、端末が名前で選ぶ（catalogMatch）
 */
export function planFinishShopping(input: {
  status: string
  entries: readonly FinishEntry[]
  at: Date
  location?: string | null
}): FinishShoppingPlan {
  if (!canTransition(input.status as ListStatus, ListStatus.COMPLETED)) {
    return { ok: false, reason: "not_in_progress" }
  }
  if (!input.entries.some((e) => e.checked)) {
    return { ok: false, reason: "no_checked_items" }
  }
  return {
    ok: true,
    listState: {
      status: ListStatus.COMPLETED,
      completedAt: input.at,
      purchasedAt: input.at,
      location: input.location ?? null,
    },
    removeEntryIds: input.entries.filter((e) => !e.checked).map((e) => e.id),
  }
}
