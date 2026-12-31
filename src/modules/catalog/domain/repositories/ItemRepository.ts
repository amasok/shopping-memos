import type { DbTransaction } from "@/infrastructure/db/ownership"

/**
 * アイテムリポジトリインターフェース（sync.push の削除だけ。書き込みは sync.push が行う。#62 O11）
 */
export interface ItemRepository {
  /**
   * アイテムを削除。tx は、時間の上限（withinSyncWriteWindow）の中のトランザクション
   */
  delete(id: string, actorUserId: string, tx: DbTransaction): Promise<void>
}
