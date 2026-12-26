import type { SealedText, SealedValue } from "@/modules/e2ee/domain/crypto"
import { z } from "@/shared/schemas/z"

/**
 * グループの商品を操作したエージェントの、人ごとの件数と消した商品の名前（#428 の design-notices.md）。
 * お知らせの行の details に入れる。人の名前と、平文の商品の名前は入れない
 */

/** 1 回の呼び出しで消した商品の名前 */
export interface DeletedNames {
  /** 暗号化したときの、値の置き場所の ID（AAD に入る） */
  id: string
  /** 名前の配列の JSON を、グループの鍵で暗号化したもの（`e1.g`） */
  value: SealedText
  /** 入っている名前の数。サーバーは中を読めないので、上限を数えるために持つ */
  count: number
}

export interface AgentActivity {
  /** エージェントの持ち主 */
  userId: string
  itemCount: number
  /** 新しい順。上限を超えた古いものは入らない */
  deleted: DeletedNames[]
}

/** 1 人の 1 回の操作 */
export interface AgentAction {
  userId: string
  itemCount: number
  deleted?: DeletedNames & { value: SealedValue }
}

/** 1 人につき残す名前の上限。1 行が際限なく大きくならないように、呼び出しの回数と名前の数の両方で切る */
const MAX_DELETIONS = 20
const MAX_DELETED_NAMES = 50

const count = z.number().int().positive()
const detailsSchema = z.array(
  z.object({
    userId: z.string(),
    itemCount: count,
    deleted: z.array(z.object({ id: z.string(), value: z.string(), count })),
  })
)

/** 行の details を読む。ない・読めない形なら null（人を出さずに、合計だけを出す） */
export function parseAgentActivities(details: unknown): AgentActivity[] | null {
  const parsed = detailsSchema.safeParse(details)
  return parsed.success ? parsed.data : null
}

/** 新しいものから、上限に収まる分だけを残す */
function withinLimits(deletions: readonly DeletedNames[]): DeletedNames[] {
  let names = 0
  const end = deletions.findIndex((deletion, i) => {
    names += deletion.count
    return i >= MAX_DELETIONS || names > MAX_DELETED_NAMES
  })
  return deletions.slice(0, end === -1 ? undefined : end)
}

/** 今の details に、1 回の操作を足す。件数は落とさず、名前だけを上限で落とす */
export function addAgentAction(details: unknown, { userId, itemCount, deleted }: AgentAction): AgentActivity[] {
  const activities = parseAgentActivities(details) ?? []
  const before = activities.find((activity) => activity.userId === userId)
  const after: AgentActivity = {
    userId,
    itemCount: (before?.itemCount ?? 0) + itemCount,
    deleted: withinLimits([...(deleted ? [deleted] : []), ...(before?.deleted ?? [])]),
  }
  return before ? activities.map((activity) => (activity === before ? after : activity)) : [...activities, after]
}
