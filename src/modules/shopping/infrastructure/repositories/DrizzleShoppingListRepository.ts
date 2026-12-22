import { eq, and, inArray } from "drizzle-orm"
import { db } from "@/infrastructure/db/drizzle/client"
import { accessibleByUser, type DbExecutor } from "@/infrastructure/db/ownership"
import { RowNotFoundError } from "@/infrastructure/db/errors"
import { notDeleted, softDeleteValues } from "@/infrastructure/db/syncColumns"
import { shoppingLists, listItems } from "@/infrastructure/db/drizzle/schema"
import type { ShoppingListRepository } from "../../domain/repositories/ShoppingListRepository"

/** 更新・削除の対象: 論理削除されておらず、操作したユーザーが使えるリスト（#73-1） */
function writableList(id: string, actorUserId: string) {
  return and(eq(shoppingLists.id, id), notDeleted(shoppingLists), accessibleByUser(shoppingLists, actorUserId))
}

/**
 * 更新・削除の対象: 論理削除されておらず、操作したユーザーが使えるリストのアイテム。
 * リストのアイテムの user_id は入っていないことがあるので、親のリストで判定する
 */
function writableListItem(id: string, actorUserId: string) {
  return and(
    eq(listItems.id, id),
    notDeleted(listItems),
    inArray(
      listItems.listId,
      db
        .select({ id: shoppingLists.id })
        .from(shoppingLists)
        .where(and(notDeleted(shoppingLists), accessibleByUser(shoppingLists, actorUserId)))
    )
  )
}

/**
 * Drizzleを使用した買い物リストリポジトリ実装
 *
 * 書き込みは sync.push が行い（#62 O11）、ここに残るのは sync.push の削除だけ。
 * 削除は論理削除（deleted_at）で、WHERE に操作したユーザーのスコープを付ける（#62 O3b）
 */
export class DrizzleShoppingListRepository implements ShoppingListRepository {
  async delete(id: string, actorUserId: string, executor?: DbExecutor): Promise<void> {
    // リストとリストのアイテムを論理削除する（物理削除の cascade の代わり）。
    // executor を渡すと、そのトランザクションの中で行う（sync.push の 1 操作 1 トランザクション。#62 O4）
    if (executor) {
      return this.softDeleteWithItems(executor, id, actorUserId)
    }
    await db.transaction((tx) => this.softDeleteWithItems(tx, id, actorUserId))
  }

  private async softDeleteWithItems(executor: DbExecutor, id: string, actorUserId: string): Promise<void> {
    const deleted = await executor
      .update(shoppingLists)
      .set(softDeleteValues())
      .where(writableList(id, actorUserId))
      .returning({ id: shoppingLists.id })
    if (deleted.length === 0) {
      throw new RowNotFoundError("リスト")
    }
    await executor
      .update(listItems)
      .set(softDeleteValues())
      .where(and(eq(listItems.listId, id), notDeleted(listItems)))
  }

  async removeItem(id: string, actorUserId: string, executor: DbExecutor = db): Promise<void> {
    const removed = await executor
      .update(listItems)
      .set(softDeleteValues())
      .where(writableListItem(id, actorUserId))
      .returning({ id: listItems.id })
    if (removed.length === 0) {
      throw new RowNotFoundError("リストのアイテム")
    }
  }
}

// シングルトンインスタンス
export const shoppingListRepository = new DrizzleShoppingListRepository()
