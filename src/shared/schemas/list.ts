import { z } from "./z"
import { REQUEST_LIMITS, TEXT_LIMITS, quantitySchema, tagIdsSchema } from "./limits"

// リスト作成
export const createListSchema = z.object({
  // クライアントで採番した ID（#62 O3b）。省略するとサーバーで採番する。使用済みなら CONFLICT
  id: z.string().uuid().optional(),
  name: z.string().min(1, "名前は必須です").max(TEXT_LIMITS.listName, `名前は${TEXT_LIMITS.listName}文字以内です`),
  tagIds: tagIdsSchema.optional(), // タグでフィルタしてアイテムを追加
  itemIds: z
    .array(z.string().uuid())
    .max(REQUEST_LIMITS.itemIds, `アイテムは${REQUEST_LIMITS.itemIds}件までです`)
    .optional(), // 直接アイテムを指定
  groupId: z.string().uuid().optional(),
})

export type CreateListInput = z.infer<typeof createListSchema>

// リストにアイテム追加（既存アイテムを追加）
export const addItemToListSchema = z.object({
  // 作るリストのアイテムの ID（クライアントで採番。#62 O3b）。省略するとサーバーで採番する。使用済みなら CONFLICT
  id: z.string().uuid().optional(),
  listId: z.string().uuid(),
  itemId: z.string().uuid(),
})

export type AddItemToListInput = z.infer<typeof addItemToListSchema>

// リストに新規アイテム追加（直接入力）
export const addNewItemToListSchema = z.object({
  // 作るリストのアイテムの ID（クライアントで採番。#62 O3b）。同時に作るカタログのアイテムの ID はサーバーで採番する
  id: z.string().uuid().optional(),
  listId: z.string().uuid(),
  name: z.string().min(1, "名前は必須です").max(TEXT_LIMITS.listName, `名前は${TEXT_LIMITS.listName}文字以内です`),
  quantity: quantitySchema.default(1),
  memo: z.string().max(TEXT_LIMITS.memo, `メモは${TEXT_LIMITS.memo}文字以内です`).optional(),
  tagIds: tagIdsSchema.optional(),
})

export type AddNewItemToListInput = z.infer<typeof addNewItemToListSchema>
