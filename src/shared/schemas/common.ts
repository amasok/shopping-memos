import { z } from "./z"

// ID
export const idSchema = z.string().uuid()

// グループスコープ（多くのクエリで使用）
export const groupScopeSchema = z.object({
  groupId: z.string().uuid().optional(),
})

export type GroupScope = z.infer<typeof groupScopeSchema>
