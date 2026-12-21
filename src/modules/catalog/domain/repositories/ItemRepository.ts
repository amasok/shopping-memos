import type { DbExecutor } from "@/infrastructure/db/ownership"

/**
 * アイテムリポジトリインターフェース（sync.push の削除だけ。書き込みは sync.push が行う。#62 O11）
 */
export interface ItemRepository {
  /**
   * アイテムを削除
   */
  delete(id: string, actorUserId: string, executor?: DbExecutor): Promise<void>
}
