import type { DbTransaction } from "@/infrastructure/db/ownership"

/**
 * 買い物リストリポジトリインターフェース（sync.push の削除だけ。書き込みは sync.push が行う。#62 O11）。
 * tx は、時間の上限（withinSyncWriteWindow）の中のトランザクション
 */
export interface ShoppingListRepository {
  /**
   * 買い物リストを削除（リストのアイテムも論理削除する）
   */
  delete(id: string, actorUserId: string, tx: DbTransaction): Promise<void>

  /**
   * リストからアイテムを外す（論理削除）
   */
  removeItem(id: string, actorUserId: string, tx: DbTransaction): Promise<void>
}
