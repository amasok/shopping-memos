import { eq, and } from "drizzle-orm"
import { db } from "@/infrastructure/db/drizzle/client"
import { accessibleByUser, type DbExecutor } from "@/infrastructure/db/ownership"
import { RowNotFoundError } from "@/infrastructure/db/errors"
import { notDeleted, softDeleteValues } from "@/infrastructure/db/syncColumns"
import { items, itemTags } from "@/infrastructure/db/drizzle/schema"
import type { ItemRepository } from "../../domain/repositories/ItemRepository"

/** 更新・削除の対象: 論理削除されておらず、操作したユーザーが使えるアイテム（#73-1） */
function writableItem(id: string, actorUserId: string) {
  return and(eq(items.id, id), notDeleted(items), accessibleByUser(items, actorUserId))
}

/**
 * Drizzleを使用したアイテムリポジトリ実装
 *
 * 書き込みは sync.push が行い（#62 O11）、ここに残るのは sync.push の削除だけ。
 * 削除は論理削除（deleted_at）で、WHERE に操作したユーザーのスコープを付ける（#62 O3b）
 */
export class DrizzleItemRepository implements ItemRepository {
  async delete(id: string, actorUserId: string, executor?: DbExecutor): Promise<void> {
    // 論理削除。tombstone にタグは要らないので、タグの関連は消す（タグの使用数にも数えない）
    // executor を渡すと、そのトランザクションの中で行う（sync.push の 1 操作 1 トランザクション。#62 O4）
    if (executor) {
      return this.softDelete(executor, id, actorUserId)
    }
    await db.transaction((tx) => this.softDelete(tx, id, actorUserId))
  }

  private async softDelete(executor: DbExecutor, id: string, actorUserId: string): Promise<void> {
    const deleted = await executor
      .update(items)
      .set(softDeleteValues())
      .where(writableItem(id, actorUserId))
      .returning({ id: items.id })
    if (deleted.length === 0) {
      throw new RowNotFoundError("アイテム")
    }
    await executor.delete(itemTags).where(eq(itemTags.itemId, id))
  }
}

// シングルトンインスタンス
export const itemRepository = new DrizzleItemRepository()
