import type { DbTransaction } from "@/infrastructure/db/ownership"
import type { GetTagsQuery, TagWithUsageCount } from "../entities/Tag"

/**
 * タグリポジトリインターフェース
 */
export interface TagRepository {
  /**
   * タグ一覧を取得（フィルタリング可能）
   */
  findMany(query: GetTagsQuery): Promise<TagWithUsageCount[]>

  /**
   * タグを削除。tx は、時間の上限（withinSyncWriteWindow）の中のトランザクション
   */
  delete(id: string, actorUserId: string, tx: DbTransaction): Promise<void>
}
