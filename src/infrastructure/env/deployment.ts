/**
 * 環境変数の確認で共通に使う判定（#388）。認証・メール・列の暗号化・メールの照合の鍵が使う
 *
 * E2E 専用の機能の判定（src/lib/e2e/guard.ts）は、向きが逆（Vercel で無効にする）なので、ここにまとめない
 */

export type Env = Record<string, string | undefined>

/**
 * 開発用の値で埋めてはいけない環境か。Vercel（VERCEL_ENV が development 以外。知らない値も含む）か、
 * NODE_ENV=production（ローカルや CI の next start も含む）
 */
export function isDeployed(env: Env): boolean {
  return Boolean(env.VERCEL_ENV && env.VERCEL_ENV !== "development") || env.NODE_ENV === "production"
}

/** Vercel の production か preview か。CI・E2E の next start は含まない（ダミーの鍵で動かすため） */
export function isVercelDeployment(env: Env): boolean {
  return env.VERCEL_ENV === "production" || env.VERCEL_ENV === "preview"
}

/** テスト・CI・E2E・開発用のダミーの値に付けている印。Vercel で使われたら貼り間違い */
const DUMMY_MARKERS = /not-for-production|dev-only|e2e-ci-only|e2e-local|test-only/i

/** ダミーの印を含むか。鍵のバイト列は ASCII として読んで探す */
export function hasDummyMarker(value: string | Buffer): boolean {
  return DUMMY_MARKERS.test(typeof value === "string" ? value : value.toString("latin1"))
}

const KEY_BYTES = 32
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

/** base64 の 32 バイトの鍵を読む。形・長さが違う、または正規の base64 でなければ null */
export function decodeBase64Key(encoded: string): Buffer | null {
  if (!BASE64_PATTERN.test(encoded)) return null
  const key = Buffer.from(encoded, "base64")
  return key.length === KEY_BYTES && key.toString("base64") === encoded ? key : null
}
