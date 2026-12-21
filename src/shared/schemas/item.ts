import { z } from "./z"
import { TEXT_LIMITS, quantitySchema, tagIdsSchema } from "./limits"

// アイテム作成
export const createItemSchema = z.object({
  // クライアントで採番した ID（#62 O3b）。省略するとサーバーで採番する。使用済みなら CONFLICT
  id: z.string().uuid().optional(),
  name: z.string().min(1, "名前は必須です").max(TEXT_LIMITS.itemName, `名前は${TEXT_LIMITS.itemName}文字以内です`),
  quantity: quantitySchema.default(1),
  memo: z.string().max(TEXT_LIMITS.memo, `メモは${TEXT_LIMITS.memo}文字以内です`).optional(),
  tagIds: tagIdsSchema.default([]),
  groupId: z.string().uuid().optional(),
})

export type CreateItemInput = z.infer<typeof createItemSchema>

// アイテム更新
export const updateItemSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1, "名前は必須です").max(TEXT_LIMITS.itemName, `名前は${TEXT_LIMITS.itemName}文字以内です`).optional(),
  quantity: quantitySchema.optional(),
  memo: z.string().max(TEXT_LIMITS.memo, `メモは${TEXT_LIMITS.memo}文字以内です`).nullish(),
  tagIds: tagIdsSchema.optional(),
})

export type UpdateItemInput = z.infer<typeof updateItemSchema>
