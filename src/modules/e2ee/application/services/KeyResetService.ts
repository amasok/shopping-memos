import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import type { KeySetRepository } from "../../domain/repositories/KeySetRepository"
import { RESET_GRACE_MS, isInResetCooldown, resetExpiresAt, resetRequestState } from "../../domain/resetPolicy"
import { E2eeError, requireAuthKey, requireKeys } from "./keySetGuards"

export interface ResetRequestView {
  executeAfter: Date
  expiresAt: Date
  /** この要求で申し込みができたか（すでにあれば false。本人への通知に使う） */
  created: boolean
}

/**
 * 個人のデータを消して作り直す（7 日の猶予。#299。design-recovery.md）。userId はログイン中の本人のもの。
 * 鍵をなくした人の入口なので、申し込みと実行に authKey を求めない。直近のログインは呼び出し側（ルーター）が確かめる
 */
export class KeyResetService {
  private readonly now: () => Date

  constructor(private readonly deps: { repository: KeySetRepository; now?: () => Date }) {
    this.now = deps.now ?? (() => new Date())
  }

  /** 申し込む。有効な申し込みがあれば、期限を延ばさずにそれを返す */
  async request(userId: string): Promise<ResetRequestView> {
    return this.deps.repository.withLock(userId, { create: false }, async (locked) => {
      const keySet = requireKeys(locked)
      const now = this.now()
      const state = resetRequestState(keySet, now)
      if (keySet.resetExecuteAfter && (state === "waiting" || state === "executable")) {
        const executeAfter = keySet.resetExecuteAfter
        return { executeAfter, expiresAt: resetExpiresAt(executeAfter), created: false }
      }
      if (isInResetCooldown(keySet, now)) throw new E2eeError(E2EE_ERRORS.resetCooldown)
      const executeAfter = new Date(now.getTime() + RESET_GRACE_MS)
      await locked.addNotice("reset_requested", now)
      await locked.requestReset(now, executeAfter)
      return { executeAfter, expiresAt: resetExpiresAt(executeAfter), created: true }
    })
  }

  /** 取り消す。鍵を持つ人（authKey を示せる人）だけ */
  async cancel(userId: string, { authKey }: { authKey: string }): Promise<void> {
    await this.deps.repository.withLock(userId, { create: false }, async (locked) => {
      const keySet = requireAuthKey(locked, authKey)
      const now = this.now()
      const state = resetRequestState(keySet, now)
      if (state === "none") throw new E2eeError(E2EE_ERRORS.resetNotRequested)
      if (state === "expired") throw new E2eeError(E2EE_ERRORS.resetExpired)
      await locked.addNotice("reset_cancelled", now)
      await locked.cancelReset(now)
    })
  }

  /** 実行する。ロックの中で申し込みを確かめ直してから、個人のデータを消して世代を 1 つ上げる */
  async execute(userId: string): Promise<{ generation: number }> {
    return this.deps.repository.withLock(userId, { create: false }, async (locked) => {
      const now = this.now()
      const state = locked.keySet ? resetRequestState(locked.keySet, now) : "none"
      if (!locked.keySet || state === "none") throw new E2eeError(E2EE_ERRORS.resetNotRequested)
      if (state === "waiting") throw new E2eeError(E2EE_ERRORS.resetTooEarly)
      if (state === "expired") throw new E2eeError(E2EE_ERRORS.resetExpired)
      const generation = locked.keySet.generation + 1
      await locked.addNotice("reset_executed", now)
      await locked.executeReset(generation, now)
      return { generation }
    })
  }
}
