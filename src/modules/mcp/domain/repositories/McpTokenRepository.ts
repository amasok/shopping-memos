import type { KeySet } from "@/modules/e2ee/domain/repositories/KeySetRepository"
import type { McpScope } from "@/shared/schemas/mcpTokens"

/** 発行するトークンの行（#304）。トークンの秘密は届かないので、置けない */
export interface NewMcpToken {
  id: string
  name: string
  proofHash: string
  /** 包んだデータの鍵（`w1.`） */
  wrappedDataKey: string
  keyGeneration: number
  scopes: readonly McpScope[]
  createdAt: Date
  expiresAt: Date
}

/** 一覧に出すもの。証しのハッシュと包みは返さない */
export interface McpTokenSummary {
  id: string
  /** 利用者が付けた名前。読めなければ null（取り消しはできるように、行は出す） */
  name: string | null
  scopes: string[]
  createdAt: Date
  expiresAt: Date
  lastUsedAt: Date | null
}

/** 要求のトークンを確かめるために読む行と、持ち主の鍵の組の状態 */
export interface McpTokenRecord {
  id: string
  userId: string
  proofHash: string
  /** 列の暗号文（`s1.`）のまま。鍵を開くときに、はじめて復号する */
  sealedWrap: string | null
  keyGeneration: number
  scopes: string[]
  environment: string
  expiresAt: Date
  lastUsedAt: Date | null
  /** 鍵の組がなければ null */
  keySet: Pick<KeySet, "generation" | "authKeyHash" | "encryptionStartedAt"> | null
}

/** 持ち主の鍵の組の行をロックしたトランザクションの中でできること */
export interface LockedMcpTokens {
  readonly keySet: KeySet | null
  /** 期限の切れていない、今の環境のトークンの数 */
  countUsable(now: Date): Promise<number>
  /** お知らせを残してから行を入れる。同じ ID の行があれば DuplicateIdError */
  insert(token: NewMcpToken): Promise<void>
}

/** どの処理も、リポジトリを作るときに渡した環境のトークンだけを対象にする（find は環境も返し、呼ぶ側が確かめる） */
export interface McpTokenRepository {
  /** 新しい順。期限の切れたものも、掃除で消えるまで返す */
  list(userId: string): Promise<McpTokenSummary[]>
  withLock<T>(userId: string, work: (locked: LockedMcpTokens) => Promise<T>): Promise<T>
  /**
   * 本人のトークンを、お知らせを残して、包みごと消す。tokenId を渡さなければ全部。
   * 当てはまるものがなければ何もしない（ほかの人のトークンか、ないトークンかを区別しない）
   */
  revoke(userId: string, now: Date, tokenId?: string): Promise<void>
  find(tokenId: string): Promise<McpTokenRecord | null>
  /** McpTokenRecord の sealedWrap を、包み（`w1.`）に戻す。読めなければ例外（値は含まない） */
  openWrap(sealedWrap: string): string
  /** 最後に使った日時を書く。staleBefore より後に使っていれば書かない */
  touch(tokenId: string, now: Date, staleBefore: Date): Promise<void>
}
