import type { DbExecutor } from "@/infrastructure/db/ownership"

/**
 * 買い物リストリポジトリインターフェース（sync.push の削除だけ。書き込みは sync.push が行う。#62 O11）
 */
export interface ShoppingListRepository {
  /**
   * 買い物リストを削除（リストのアイテムも論理削除する）
   */
  delete(id: string, actorUserId: string, executor?: DbExecutor): Promise<void>

  /**
   * リストからアイテムを外す（論理削除）
   */
  removeItem(id: string, actorUserId: string, executor?: DbExecutor): Promise<void>
}
