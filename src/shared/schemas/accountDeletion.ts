import { z } from "./z"
import { idSchema } from "./common"
import { userIdSchema } from "./groupKeys"

/** 1 回の退会の申し込みで選べるグループの数 */
export const MAX_GROUP_CHOICES = 100

/** オーナーのグループの行き先。account_deletions.group_choices の中身（#360 の design D2） */
export const groupChoiceSchema = z.discriminatedUnion("action", [
  z.object({ groupId: idSchema, action: z.literal("transfer"), successorId: userIdSchema }),
  z.object({ groupId: idSchema, action: z.literal("delete") }),
])
export type GroupChoice = z.infer<typeof groupChoiceSchema>

export const groupChoicesSchema = z.array(groupChoiceSchema).max(MAX_GROUP_CHOICES)
