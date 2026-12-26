import type { GroupChainLink } from "@/modules/e2ee/domain/groupKeyCopy"

/**
 * 今使えると確かめたグループの、本人の鍵の包み（#428）。鍵そのものではなく、本人のデータの鍵がないと開けない。
 * 公開鍵で包まれて届いただけの鍵（sealed）は、サーバーでは開かないので持たない
 */
export interface McpGroupChain {
  groupId: string
  /** 今の鍵の ID */
  currentKeyId: string | null
  chain: readonly GroupChainLink[]
}

export interface McpUsableGroup extends McpGroupChain {
  /** `e1.g` のまま。サーバーの列の暗号化が読めない値は空文字にする */
  name: string
}

export interface McpGroupList {
  /** 読んだ時点の、個人の鍵の世代。鍵の組がなければ null */
  generation: number | null
  /** 個人の行に平文が残っていないか。残っていれば、グループは空で返す */
  migrated: boolean
  groups: McpUsableGroup[]
  /** 入っているのに今は使えないグループの数。どのグループか・なぜかは返さない */
  unavailableCount: number
}

export interface McpGroupReader {
  /** 本人が入っているグループを、使えるかを確かめて返す */
  readGroups(userId: string): Promise<McpGroupList>
}
