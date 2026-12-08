import { db } from "@/infrastructure/db/drizzle/client"
import type { DbExecutor } from "@/infrastructure/db/ownership"
import type { SyncEntity, SyncOperationType } from "@/modules/sync/domain/entities/SyncOperation"
import { syncRepository } from "@/modules/sync/infrastructure/repositories/DrizzleSyncRepository"
import type {
  Item,
  CreateItemInput,
  UpdateItemInput,
  GetItemsQuery,
  ItemWithTags,
} from "../../domain/entities/Item"
import type {
  Tag,
  CreateTagInput,
  UpdateTagInput,
  GetTagsQuery,
  TagWithUsageCount,
} from "../../domain/entities/Tag"
import type { ItemRepository } from "../../domain/repositories/ItemRepository"
import type { TagRepository } from "../../domain/repositories/TagRepository"

/**
 * Catalog同期サービス
 * CRUD操作と同期ログ記録を統合
 *
 * 書き込みと同期ログ（sync_operations）は 1 つのトランザクションに入れる。
 * 同期ログだけが失敗したとき、書き込みも戻して、利用者に「失敗」と返した操作が残らないようにする（#285）
 */
export class CatalogSyncService {
  constructor(
    private itemRepository: ItemRepository,
    private tagRepository: TagRepository
  ) {}

  /**
   * write をトランザクションの中で行い、同じトランザクションで同期ログを 1 件書く
   * @param log write の結果から、同期ログの対象とペイロードを作る
   */
  private writeWithLog<T>(
    userId: string,
    entity: SyncEntity,
    operation: SyncOperationType,
    write: (tx: DbExecutor) => Promise<T>,
    log: (result: T) => { entityId: string; payload: Record<string, unknown> }
  ): Promise<T> {
    return db.transaction(async (tx) => {
      const result = await write(tx)
      const { entityId, payload } = log(result)
      await syncRepository.createOperation(
        { id: crypto.randomUUID(), userId, entity, entityId, operation, payload },
        tx
      )
      return result
    })
  }

  // === アイテム ===

  async createItem(input: CreateItemInput, userId: string): Promise<Item> {
    return this.writeWithLog(userId, "item", "create", (tx) => this.itemRepository.create(input, tx), itemLog)
  }

  async updateItem(input: UpdateItemInput, userId: string): Promise<Item> {
    return this.writeWithLog(
      userId,
      "item",
      "update",
      (tx) => this.itemRepository.update(input, userId, tx),
      itemLog
    )
  }

  async deleteItem(id: string, userId: string): Promise<void> {
    await this.writeWithLog(
      userId,
      "item",
      "delete",
      (tx) => this.itemRepository.delete(id, userId, tx),
      () => ({ entityId: id, payload: { id } })
    )
  }

  async markItemAsPurchased(id: string, userId: string): Promise<Item> {
    return this.writeWithLog(
      userId,
      "item",
      "update",
      (tx) => this.itemRepository.markAsPurchased(id, userId, tx),
      itemLog
    )
  }

  async markItemAsUnpurchased(id: string, userId: string): Promise<Item> {
    return this.writeWithLog(
      userId,
      "item",
      "update",
      (tx) => this.itemRepository.markAsUnpurchased(id, userId, tx),
      itemLog
    )
  }

  // 読み取り操作は同期ログ不要
  async getItem(id: string): Promise<ItemWithTags | null> {
    return this.itemRepository.findById(id)
  }

  async getItems(query: GetItemsQuery): Promise<ItemWithTags[]> {
    return this.itemRepository.findMany(query)
  }

  async canAccessItem(itemId: string, userId: string): Promise<boolean> {
    return this.itemRepository.canAccess(itemId, userId)
  }

  // === タグ ===

  async createTag(input: CreateTagInput, userId: string): Promise<Tag> {
    return this.writeWithLog(userId, "tag", "create", (tx) => this.tagRepository.create(input, tx), tagLog)
  }

  async updateTag(input: UpdateTagInput, userId: string): Promise<Tag> {
    return this.writeWithLog(userId, "tag", "update", (tx) => this.tagRepository.update(input, userId, tx), tagLog)
  }

  async deleteTag(id: string, userId: string): Promise<void> {
    await this.writeWithLog(
      userId,
      "tag",
      "delete",
      (tx) => this.tagRepository.delete(id, userId, tx),
      () => ({ entityId: id, payload: { id } })
    )
  }

  // 読み取り操作は同期ログ不要
  async getTag(id: string): Promise<Tag | null> {
    return this.tagRepository.findById(id)
  }

  async getTags(query: GetTagsQuery): Promise<TagWithUsageCount[]> {
    return this.tagRepository.findMany(query)
  }

  async canAccessTag(tagId: string, userId: string): Promise<boolean> {
    return this.tagRepository.canAccess(tagId, userId)
  }
}

/** 書いたアイテムの行を、そのまま同期ログのペイロードにする */
function itemLog(item: Item) {
  return { entityId: item.id, payload: { ...item } }
}

/** 書いたタグの行を、そのまま同期ログのペイロードにする */
function tagLog(tag: Tag) {
  return { entityId: tag.id, payload: { ...tag } }
}
