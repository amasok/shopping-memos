import type { McpGroupChain } from "./McpGroupReader"
import type { McpNamedRow } from "./McpItemReader"

/** 書く前に確かめる商品。値は `e1.` のまま。サーバーの列の暗号化が読めない値は空文字にする */
export interface McpTargetItem {
  id: string
  name: string
  quantity: number
  memo: string | null
  /** 同じ範囲の、消えていないタグだけ */
  tagIds: string[]
}

/** 今使えると確かめた、書く先のグループ（#428） */
export interface McpTargetGroup extends McpGroupChain {
  /** 鍵の入れ替えを待っていて、今は書けない */
  rotationNeeded: boolean
  /** オーナーが商品の削除も許している */
  deleteAllowed: boolean
}

export interface McpTargets {
  /** 読んだ時点の、個人の鍵の世代。鍵の組がなければ null */
  generation: number | null
  /** 個人の行に平文が残っていないか。残っていれば、商品とタグは空で返す */
  migrated: boolean
  /** DB の今の時刻（書く操作の時刻にする） */
  now: Date
  /** 選んだグループを今使えるなら、その設定と鍵の包み。個人か、使えないグループなら null（使えなければ、行も空） */
  group: McpTargetGroup | null
  /** 頼んだ商品のうち、同じ範囲の、消えていないもの */
  items: McpTargetItem[]
  /** 頼んだタグのうち、同じ範囲の、消えていないもの */
  tagIds: string[]
  /** 同じ範囲の進行中のリストにある商品の行。頼まなければ空、多すぎて全部を読めなければ null */
  activeEntries: McpNamedRow[] | null
}

export interface McpTargetQuery {
  /** 選んだグループ。個人なら null */
  groupId: string | null
  itemIds: readonly string[]
  tagIds: readonly string[]
  /** 進行中のリストの商品も読むか */
  includeActiveEntries: boolean
}

/** 書く道具が扱う行を、選んだ範囲（個人か、使えるグループの 1 つ）から読む。範囲の外の行と消した行は、ない行と同じに返さない */
export interface McpTargetReader {
  readTargets(userId: string, query: McpTargetQuery): Promise<McpTargets>
}
