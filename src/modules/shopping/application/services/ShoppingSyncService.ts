import type { DbExecutor, DbTransaction } from "@/infrastructure/db/ownership"
import { writeWithSyncLog, type SyncLogEntry } from "@/modules/sync/application/services/writeWithSyncLog"
import { deleteCatalogItemsWithList } from "./shoppingCompletion"
import type { ShoppingListRepository } from "../../domain/repositories/ShoppingListRepository"
import type {
  ShoppingList,
  ShoppingListWithItems,
  CreateShoppingListInput,
  UpdateShoppingListInput,
  GetShoppingListsQuery,
  GetPurchaseHistoryQuery,
} from "../../domain/entities/ShoppingList"
import type {
  ListItem,
  CreateListItemInput,
  UpdateListItemInput,
} from "../../domain/entities/ListItem"

/**
 * Shopping同期サービス
 * CRUD操作と同期ログ記録を統合
 *
 * 書き込みと同期ログ（sync_operations）は 1 つのトランザクションに入れる。
 * 同期ログだけが失敗したとき、書き込みも戻して、利用者に「失敗」と返した操作が残らないようにする（#289）。
 * executor を受け取るメソッドは、呼び出し元のトランザクションの中で書く（ほかの書き込みとまとめるため）
 */
export class ShoppingSyncService {
  constructor(
    private shoppingListRepository: ShoppingListRepository
  ) {}

  // === リスト操作 ===

  async createList(
    input: Omit<CreateShoppingListInput, "userId">,
    userId: string,
    executor?: DbTransaction
  ): Promise<ShoppingList> {
    return writeWithSyncLog(
      executor,
      (tx) => this.shoppingListRepository.create({ ...input, userId }, tx),
      (list) => ({ userId, entity: "list", entityId: list.id, operation: "create", payload: { ...list } })
    )
  }

  async updateList(input: UpdateShoppingListInput, userId: string): Promise<ShoppingList> {
    return writeWithSyncLog(
      undefined,
      (tx) => this.shoppingListRepository.update(input, userId, tx),
      (list) => ({ userId, entity: "list", entityId: list.id, operation: "update", payload: { ...list } })
    )
  }

  /**
   * リストを削除する（リストの商品もまとめて論理削除される）
   * @param options.deleteCatalogItems true なら、同じトランザクションで、リストの商品と同じ名前・同じスコープの
   *   未購入のカタログの商品も論理削除する（179b）。同期ログも同じトランザクションで書く（#289）
   */
  async deleteList(id: string, userId: string, options: { deleteCatalogItems?: boolean } = {}): Promise<void> {
    await writeWithSyncLog(
      undefined,
      async (tx) => {
        const ids = options.deleteCatalogItems ? await deleteCatalogItemsWithList(tx, id, userId) : []
        await this.shoppingListRepository.delete(id, userId, tx)
        return ids
      },
      (deletedCatalogItemIds) => deleteLogs(userId, id, deletedCatalogItemIds)
    )
  }

  // 読み取り操作は同期ログ不要
  async getList(id: string): Promise<ShoppingListWithItems | null> {
    return this.shoppingListRepository.findById(id)
  }

  async getLists(query: GetShoppingListsQuery): Promise<ShoppingListWithItems[]> {
    return this.shoppingListRepository.findMany(query)
  }

  async canAccessList(listId: string, userId: string): Promise<boolean> {
    return this.shoppingListRepository.canAccess(listId, userId)
  }

  // === リストアイテム操作 ===

  async addItem(input: CreateListItemInput, userId: string, executor?: DbTransaction): Promise<ListItem> {
    return writeWithSyncLog(
      executor,
      (tx) => this.shoppingListRepository.addItem(input, tx),
      (item) => ({ userId, entity: "listItem", entityId: item.id, operation: "create", payload: { ...item } })
    )
  }

  async updateItem(input: UpdateListItemInput, userId: string): Promise<ListItem> {
    return writeWithSyncLog(
      undefined,
      (tx) => this.shoppingListRepository.updateItem(input, userId, tx),
      (item) => ({ userId, entity: "listItem", entityId: item.id, operation: "update", payload: { ...item } })
    )
  }

  async removeItem(id: string, userId: string): Promise<void> {
    await writeWithSyncLog(
      undefined,
      (tx) => this.shoppingListRepository.removeItem(id, userId, tx),
      () => ({ userId, entity: "listItem", entityId: id, operation: "delete", payload: { id } })
    )
  }

  async getItem(id: string): Promise<ListItem | null> {
    return this.shoppingListRepository.findItemById(id)
  }

  async canAccessItem(itemId: string, userId: string): Promise<boolean> {
    return this.shoppingListRepository.canAccessItem(itemId, userId)
  }

  // === 購入履歴操作（purchasedAtが入っているリスト） ===

  async getHistory(query: GetPurchaseHistoryQuery): Promise<ShoppingListWithItems[]> {
    return this.shoppingListRepository.findPurchaseHistory(query)
  }

  async getHistoryById(id: string): Promise<ShoppingListWithItems | null> {
    const list = await this.shoppingListRepository.findById(id)
    // purchasedAtが入っているリストのみ履歴として返す
    if (list && list.purchasedAt) {
      return list
    }
    return null
  }

  /**
   * 履歴を削除する（リスト削除。list_items もまとめて論理削除される）
   * @param deleteCatalogItems 同じトランザクションで行う、カタログのアイテムの削除（削除したアイテムの ID を返す）。
   *   リストの削除か同期ログの書き込みが失敗したら、カタログのアイテムの削除も戻す。
   *   削除したカタログのアイテムの同期ログも、同じトランザクションで書く（#289）
   * @returns deleteCatalogItems が削除したカタログのアイテムの ID
   */
  async deleteHistory(
    id: string,
    userId: string,
    deleteCatalogItems?: (executor: DbExecutor) => Promise<string[]>
  ): Promise<string[]> {
    return writeWithSyncLog(
      undefined,
      async (tx) => {
        const ids = deleteCatalogItems ? await deleteCatalogItems(tx) : []
        await this.shoppingListRepository.delete(id, userId, tx)
        return ids
      },
      (deletedCatalogItemIds) => deleteLogs(userId, id, deletedCatalogItemIds)
    )
  }

  async canAccessHistory(listId: string, userId: string): Promise<boolean> {
    return this.shoppingListRepository.canAccess(listId, userId)
  }
}

/** リストの削除の同期ログ: 一緒に削除したカタログのアイテム、リストの順 */
function deleteLogs(userId: string, listId: string, deletedCatalogItemIds: string[]): SyncLogEntry[] {
  return [
    ...deletedCatalogItemIds.map(
      (itemId): SyncLogEntry => ({ userId, entity: "item", entityId: itemId, operation: "delete", payload: { id: itemId } })
    ),
    { userId, entity: "list", entityId: listId, operation: "delete", payload: { id: listId } },
  ]
}
