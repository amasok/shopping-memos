import { z } from "./z"

// タグ取得クエリ
export const getTagsQuerySchema = z.object({
  groupId: z.string().uuid().nullish(), // undefined または null を許可
})
