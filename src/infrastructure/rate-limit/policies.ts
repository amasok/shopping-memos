import "server-only"
import { createLimiter, type Limiter } from "./limiter"

/**
 * 回数の上限の表（#239。決めた理由は change の design の D4）。値を変えるときはここだけを直す。
 * limiter はモジュールに 1 つずつ（メモリの回数と Redis の ephemeralCache をリクエストをまたいで使うため）。
 */
export const policies = {
  /** GET /api/ogp: 送信元 IP ごとに 1 分 60 回。いつもメモリ（ログインなしで呼べるので Redis を使わない） */
  ogp: createLimiter({ name: "ogp", limit: 60, windowSec: 60, store: "memory" }),
  /** identity.joinByInviteCode: 送信元 IP ごとに 1 時間 30 回 */
  joinByInviteCode: createLimiter({ name: "joinByInviteCode", limit: 30, windowSec: 3600, store: "redis-or-memory" }),
  /** sync.merge: ユーザーごとに 1 時間 20 回 */
  syncMerge: createLimiter({ name: "syncMerge", limit: 20, windowSec: 3600, store: "redis-or-memory" }),
  /** sync.push: ユーザーごとに 1 分 60 回 */
  syncPush: createLimiter({ name: "syncPush", limit: 60, windowSec: 60, store: "redis-or-memory" }),
  /**
   * e2ee の鍵の準備と包みの変更: ユーザーごとに 1 時間 20 回（合わせて数える。#299）。
   * 変更のたびに行が増え、通知のメールを送る（送信サービスの 1 日の上限を使い切らせない）
   */
  e2eeKeyChange: createLimiter({ name: "e2eeKeyChange", limit: 20, windowSec: 3600, store: "redis-or-memory" }),
} satisfies Record<string, Limiter>

/** テスト用: 全部の limiter の回数を消す */
export function resetRateLimiters(): void {
  for (const limiter of Object.values(policies)) limiter.reset()
}
