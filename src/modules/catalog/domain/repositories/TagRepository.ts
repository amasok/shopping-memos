import type { DbExecutor } from "@/infrastructure/db/ownership"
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
   * タグを削除
   */
  delete(id: string, actorUserId: string, executor?: DbExecutor): Promise<void>
}
