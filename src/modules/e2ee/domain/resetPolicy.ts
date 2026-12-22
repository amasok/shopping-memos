import type { KeySet } from "./repositories/KeySetRepository"

/** 「個人のデータを消して作り直す」の期間の規則（#299。design-recovery.md） */

const DAY_MS = 24 * 60 * 60 * 1000
/** 申し込みから実行できるまで */
export const RESET_GRACE_MS = 7 * DAY_MS
/** 実行できる期間 */
export const RESET_WINDOW_MS = 7 * DAY_MS
/** 取り消してから、新しい申し込みを断る期間 */
export const RESET_COOLDOWN_MS = 30 * DAY_MS

/** 申し込みが無効になる時刻 */
export function resetExpiresAt(executeAfter: Date): Date {
  return new Date(executeAfter.getTime() + RESET_WINDOW_MS)
}

export type ResetRequestState = "none" | "waiting" | "executable" | "expired"

/** 作り直しの申し込みの今の状態。無効になった申し込みは列に残る（ないのと同じに扱う） */
export function resetRequestState({ resetExecuteAfter }: Pick<KeySet, "resetExecuteAfter">, now: Date): ResetRequestState {
  if (!resetExecuteAfter) return "none"
  if (now < resetExecuteAfter) return "waiting"
  return now < resetExpiresAt(resetExecuteAfter) ? "executable" : "expired"
}

/** 取り消しから 30 日たっていないか */
export function isInResetCooldown({ resetCancelledAt }: Pick<KeySet, "resetCancelledAt">, now: Date): boolean {
  return resetCancelledAt !== null && now.getTime() < resetCancelledAt.getTime() + RESET_COOLDOWN_MS
}
