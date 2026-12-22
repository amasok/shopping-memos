import { ListStatus } from "../value-objects/ListStatus"
import type { DateValue, ListStateValues } from "./listState"

/**
 * 購入履歴を取り消せるか: 購入日時が入っているリスト（= 購入履歴）だけ（#179）
 *
 * 取り消しは completed → in_progress に戻すが、「完了の逆」ではなく購入日時の有無で決まる別の操作なので、
 * 一方通行の canTransition（ListStatus.ts）は通さない（design.md D2）
 */
export function canRevert(list: { purchasedAt: DateValue }): boolean {
  return list.purchasedAt !== null && list.purchasedAt !== undefined
}

export type RevertHistoryPlan =
  | {
      ok: true
      /** 取り消し後のリストの状態（進行中・日時と場所なし） */
      listState: ListStateValues
    }
  | { ok: false; reason: "not_completed" }

/**
 * 履歴の取り消しの計画（#179。specs/shopping「履歴の取り消し」）。
 * 未購入に戻すカタログの商品は、端末が名前で選ぶ（catalogMatch。サーバーは名前を読まない。#299）
 */
export function planRevertHistory(input: { purchasedAt: DateValue }): RevertHistoryPlan {
  if (!canRevert(input)) {
    return { ok: false, reason: "not_completed" }
  }
  return {
    ok: true,
    listState: { status: ListStatus.IN_PROGRESS, completedAt: null, purchasedAt: null, location: null },
  }
}
