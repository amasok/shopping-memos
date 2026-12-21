import { eq, and, sql, isNull, inArray } from "drizzle-orm"
import { db } from "@/infrastructure/db/drizzle/client"
import { accessibleByUser, type DbExecutor } from "@/infrastructure/db/ownership"
import { RowNotFoundError } from "@/infrastructure/db/errors"
import { notDeleted, softDeleteValues, touchFields } from "@/infrastructure/db/syncColumns"
import { items, tags, itemTags } from "@/infrastructure/db/drizzle/schema"
import type { TagRepository } from "../../domain/repositories/TagRepository"
import type { GetTagsQuery, TagWithUsageCount } from "../../domain/entities/Tag"

/** 更新・削除の対象: 論理削除されておらず、操作したユーザーが使えるタグ（#73-1） */
function writableTag(id: string, actorUserId: string) {
  return and(eq(tags.id, id), notDeleted(tags), accessibleByUser(tags, actorUserId))
}

/**
 * Drizzleを使用したタグリポジトリ実装
 *
 * 削除は論理削除（deleted_at）。取得系は削除済みを返さない（#62 O3b）
 */
export class DrizzleTagRepository implements TagRepository {
  async findMany(query: GetTagsQuery): Promise<TagWithUsageCount[]> {
    // 基本のクエリ条件を構築（論理削除済みは返さない）
    const conditions = [notDeleted(tags)]

    // グループフィルタ
    // groupId が指定されている場合はグループタグ
    // groupId が null で userId が指定されている場合は個人タグ
    if (query.groupId) {
      conditions.push(eq(tags.groupId, query.groupId))
    } else if (query.userId) {
      // 個人タグ: groupId = null かつ userId が一致
      conditions.push(isNull(tags.groupId))
      conditions.push(eq(tags.userId, query.userId))
    } else {
      // スコープ条件なしの検索は全ユーザーのタグを返してしまうため禁止
      throw new Error("findMany には groupId または userId の指定が必要です")
    }

    // タグを取得（並べ替えない。並べるのは端末。#62 O11）
    const tagsResult = await db
      .select()
      .from(tags)
      .where(conditions.length > 0 ? and(...conditions) : undefined)

    // 各タグの使用数を取得（論理削除済みのアイテムは数えない）
    const result: TagWithUsageCount[] = []
    for (const tag of tagsResult) {
      const usageCountResult = await db
        .select({ count: sql<number>`count(*)` })
        .from(itemTags)
        .innerJoin(items, eq(itemTags.itemId, items.id))
        .where(and(eq(itemTags.tagId, tag.id), notDeleted(items)))

      result.push({
        ...tag,
        usageCount: Number(usageCountResult[0]?.count ?? 0),
      })
    }

    return result
  }

  async delete(id: string, actorUserId: string, executor?: DbExecutor): Promise<void> {
    // 論理削除。タグの関連は消し、関連を外したアイテムの updated_at / tagIds のキーを更新する
    // （中間テーブルの削除は pull で伝わらないので、アイテムの変更として伝える）
    // executor を渡すと、そのトランザクションの中で行う（sync.push の 1 操作 1 トランザクション。#62 O4）
    if (executor) {
      return this.softDelete(executor, id, actorUserId)
    }
    await db.transaction((tx) => this.softDelete(tx, id, actorUserId))
  }

  private async softDelete(tx: DbExecutor, id: string, actorUserId: string): Promise<void> {
    const deleted = await tx
      .update(tags)
      .set(softDeleteValues())
      .where(writableTag(id, actorUserId))
      .returning({ id: tags.id })
    if (deleted.length === 0) {
      throw new RowNotFoundError("タグ")
    }
    const unlinked = await tx
      .delete(itemTags)
      .where(eq(itemTags.tagId, id))
      .returning({ itemId: itemTags.itemId })
    if (unlinked.length > 0) {
      await tx
        .update(items)
        .set(touchFields(items, ["tagIds"]))
        .where(inArray(items.id, unlinked.map((row) => row.itemId)))
    }
  }
}

// シングルトンインスタンス
export const tagRepository = new DrizzleTagRepository()
