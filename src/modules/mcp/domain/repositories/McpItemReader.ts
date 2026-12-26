import type { McpGroupChain } from "./McpGroupReader"

/** 一覧の位置（作った日時の新しい順、同じなら ID の逆順） */
export interface McpItemPosition {
  /** 作った日時（1970 年からのマイクロ秒。JS の Date にするとミリ秒に丸まり、続きが抜ける） */
  at: string
  id: string
}

export interface McpItemQuery {
  /** 選んだグループ。個人の商品なら null */
  groupId: string | null
  includePurchased: boolean
  /** 付けなければ、メモは DB から読まない */
  includeMemo: boolean
  /** この位置より後から */
  after: McpItemPosition | null
  limit: number
}

/**
 * 端末が暗号化した値（`e1.`）を持つ行。サーバーの列の暗号化が読めない値は空文字にする
 * （`e1.` の値は空にならないので、読めない値として扱われる）
 */
export interface McpItemRow extends McpItemPosition {
  name: string
  quantity: number
  /** メモがないか、includeMemo でなければ null */
  memo: string | null
  purchased: boolean
}

export interface McpNamedRow {
  id: string
  name: string
}

export interface McpItemPage {
  /** 読んだ時点の、個人の鍵の世代。鍵の組がなければ null */
  generation: number | null
  /** 個人の行に平文が残っていないか */
  migrated: boolean
  /** 選んだグループを今使えるなら、その鍵の包み。個人の商品か、使えないグループなら null（使えなければ、行も空） */
  group: McpGroupChain | null
  rows: McpItemRow[]
  /** rows の商品に付いた、同じ範囲の、消えていないタグ */
  tags: (McpNamedRow & { itemId: string })[]
  /** 同じ範囲の進行中のリストにある商品の行 */
  activeEntries: McpNamedRow[]
}

/**
 * 選んだ範囲（個人か、使えるグループの 1 つ）の行だけを読む。範囲の外の行は返さない。
 * グループを使えるかは、行を読むのと同じトランザクションで、呼ばれるたびに確かめる
 */
export interface McpItemReader {
  read(userId: string, query: McpItemQuery): Promise<McpItemPage>
}
