import { z } from "./z"
import { expectedUserIdSchema } from "./e2ee"
import { accessShape, groupIdSchema } from "./groupKeys"

/**
 * groupAgents ルーターの入力（#428 の design D3）。
 * 止める側（オフ・削除の許しの取り消し）は、鍵を開けない端末からもできるように、通行の値を求めない
 */

const groupShape = { groupId: groupIdSchema, expectedUserId: expectedUserIdSchema }

export const groupAgentsOfGroupInputSchema = z.object(groupShape).strict()

/** オンにする・許可する */
export const groupAgentsAccessInputSchema = z.object(accessShape).strict()

/** 「削除も許す」。オンにするときだけ、通行の値が要る */
export const setGroupAgentsDeleteInputSchema = z.discriminatedUnion("allowed", [
  z.object({ allowed: z.literal(true), ...accessShape }).strict(),
  z.object({ allowed: z.literal(false), ...groupShape }).strict(),
])

export type GroupAgentsAccessInput = z.infer<typeof groupAgentsAccessInputSchema>
export type SetGroupAgentsDeleteInput = z.infer<typeof setGroupAgentsDeleteInputSchema>
