import type { McpNamedRow } from "./McpItemReader"

/** 書く前に確かめる商品。値は `e1.` のまま。サーバーの列の暗号化が読めない値は空文字にする */
export interface McpTargetItem {
  id: string
  name: string
  quantity: number
  memo: string | null
  /** 個人の、消えていないタグだけ */
  tagIds: string[]
}

export interface McpTargets {
  /** 読んだ時点の、個人の鍵の世代。鍵の組がなければ null */
  generation: number | null
  /** 個人の行に平文が残っていないか。残っていれば、商品とタグは空で返す */
  migrated: boolean
  /** DB の今の時刻（書く操作の時刻にする） */
  now: Date
  /** 頼んだ商品のうち、個人の、消えていないもの */
  items: McpTargetItem[]
  /** 頼んだタグのうち、個人の、消えていないもの */
  tagIds: string[]
  /** 個人の進行中のリストにある商品の行。頼まなければ空、多すぎて全部を読めなければ null */
  activeEntries: McpNamedRow[] | null
}

export interface McpTargetQuery {
  itemIds: readonly string[]
  tagIds: readonly string[]
  /** 進行中のリストの商品も読むか */
  includeActiveEntries: boolean
}

/** 書く道具が扱う行を読む。グループの行・ほかの人の行・消した行は、ない行と同じに返さない */
export interface McpTargetReader {
  readTargets(userId: string, query: McpTargetQuery): Promise<McpTargets>
}
