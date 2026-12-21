import type { ListStatus } from "../value-objects/ListStatus"
import type { ListItem } from "./ListItem"

/**
 * 買い物リスト
 * purchasedAtが入っていれば購入履歴として表示
 */
export interface ShoppingList {
  id: string
  name: string
  status: ListStatus
  groupId: string | null
  createdAt: Date
  completedAt: Date | null
  purchasedAt: Date | null  // 購入日時（購入履歴として表示）
  location: string | null   // 購入場所
}

/**
 * タグ情報付きリストアイテム
 */
export interface ListItemWithTags extends ListItem {
  tags: { id: string; name: string }[]
}

/**
 * アイテム付き買い物リスト
 */
export interface ShoppingListWithItems extends ShoppingList {
  items: ListItemWithTags[]
}
