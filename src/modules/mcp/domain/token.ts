import { fromBase64Url, toBase64Url, type Bytes, type WrapContext } from "@/modules/e2ee/domain/crypto"
import type { McpTokenDays } from "@/shared/schemas/mcpTokens"

/**
 * 外部のエージェントのトークン（#304 の design-keys.md）。`smm1.<トークンの ID>.<秘密の base64url>`
 *
 * 秘密は端末で作る 32 バイトの乱数。サーバーには、要求のときにしか届かない。
 * トークンとその部品は、ログ・エラー・応答・DB のどれにも残さない
 */

const TOKEN_PATTERN =
  /^smm1\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{42}[AEIMQUYcgkosw048])$/

export interface McpToken {
  id: string
  /** 使い終わったら 0 で埋める */
  secret: Bytes
}

export function formatMcpToken({ id, secret }: McpToken): string {
  const token = `smm1.${id}.${toBase64Url(secret)}`
  // ID を大文字で渡すなど、読み戻せない形を作らない。値はメッセージに入れない
  if (!TOKEN_PATTERN.test(token)) throw new Error("トークンの部品の形が違います")
  return token
}

/** 形が違えば null */
export function parseMcpToken(value: string): McpToken | null {
  const match = TOKEN_PATTERN.exec(value)
  return match ? { id: match[1], secret: fromBase64Url(match[2]) } : null
}

/** データの鍵の包みの置き場所（AAD）。端末が包むときと、サーバーが開くときで同じものを使う */
export function mcpWrapContext(userId: string, tokenId: string, generation: number): WrapContext {
  return { userId, kind: "mcp", ref: tokenId, target: "data", version: generation }
}

const DAY_MS = 24 * 60 * 60 * 1000

export function mcpTokenExpiresAt(now: Date, days: McpTokenDays): Date {
  return new Date(now.getTime() + days * DAY_MS)
}

/** 期限が切れた行を、一覧に「期限切れ」と出すために残す期間。包みは待たずに消す */
export const EXPIRED_MCP_TOKEN_RETENTION_MS = 30 * DAY_MS

/** 最後に使った日時を書き直す間隔（要求のたびに書かない） */
export const LAST_USED_INTERVAL_MS = 5 * 60 * 1000

/**
 * 発行した環境（VERCEL_ENV。なければ local）。Preview の DB は本番の写しなので、今の環境と違うトークンは、
 * 使わせず、一覧・上限・取り消しの対象にもしない
 */
export function mcpTokenEnvironment(vercelEnv: string | undefined): string {
  return vercelEnv || "local"
}
