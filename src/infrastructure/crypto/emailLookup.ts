import { createHmac } from "node:crypto"
import { sql, type SQL } from "drizzle-orm"
import { normalizeEmail } from "@/shared/schemas/email"

/**
 * メールアドレスでユーザーを引く（#297 の design D5b）
 *
 * users.email は暗号文（毎回違う）なので、SQL で比べられない。代わりに users.email_hash に
 * `base64url(HMAC-SHA256(EMAIL_LOOKUP_KEY, normalizeEmail(email)))` を持ち、この値で引く。
 *
 * - `EMAIL_LOOKUP_KEY`: base64 の 32 バイト。OTP_EVENT_HMAC_KEY とは別の値にする（otp_events と users の値を突き合わせられないように）
 * - 本番・Vercel（VERCEL_ENV が development 以外）か NODE_ENV=production では必須。ローカルの開発で空なら開発用の鍵を使う。
 *   Vercel の production・preview では、テスト用・CI 用・開発用の鍵を断る
 * - エラーの文言には環境変数の名前だけを書き、値は書かない
 *
 * findUserIdByEmail は列の型を通らない生の SQL で引く（値はプレースホルダで渡し、sql.raw は使わない）。
 * そのため、平文のまま残った行（書き戻しの前。email_hash が NULL）の email とも比べられる。段階 4 でこの OR を外す
 */

type Env = Record<string, string | undefined>

export class EmailLookupConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "EmailLookupConfigError"
  }
}

const KEY_BYTES = 32
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

/** 開発用の鍵（"dev-only-email-lookup-key-000000" の base64）。ローカルの開発で鍵が空のときだけ使う */
export const DEV_EMAIL_LOOKUP_KEY = "ZGV2LW9ubHktZW1haWwtbG9va3VwLWtleS0wMDAwMDA="

/** テスト・CI・開発用の鍵の印（鍵のバイト列を ASCII として読んで探す）。Vercel で使われたら断る */
const DUMMY_KEY_MARKERS = /not-for-production|dev-only|e2e-ci-only|e2e-local|test-only/i

function isDeployed(env: Env): boolean {
  return Boolean(env.VERCEL_ENV && env.VERCEL_ENV !== "development") || env.NODE_ENV === "production"
}

/** 環境変数から鍵を読み、確かめる。誤りがあれば EmailLookupConfigError */
export function resolveEmailLookupKey(env: Env): Buffer {
  let raw = env.EMAIL_LOOKUP_KEY?.trim() || undefined
  if (raw === undefined) {
    if (isDeployed(env)) {
      throw new EmailLookupConfigError("メールの照合には次の環境変数が必要です: EMAIL_LOOKUP_KEY")
    }
    raw = DEV_EMAIL_LOOKUP_KEY
  }
  const key = BASE64_PATTERN.test(raw) ? Buffer.from(raw, "base64") : null
  if (!key || key.length !== KEY_BYTES || key.toString("base64") !== raw) {
    throw new EmailLookupConfigError("メールの照合の鍵は base64 の 32 バイトにしてください: EMAIL_LOOKUP_KEY")
  }
  if (env.OTP_EVENT_HMAC_KEY?.trim() === raw) {
    throw new EmailLookupConfigError("EMAIL_LOOKUP_KEY は OTP_EVENT_HMAC_KEY と別の値にしてください")
  }
  if ((env.VERCEL_ENV === "production" || env.VERCEL_ENV === "preview") && DUMMY_KEY_MARKERS.test(key.toString("latin1"))) {
    throw new EmailLookupConfigError("Vercel ではテスト用・開発用の鍵を使えません: EMAIL_LOOKUP_KEY")
  }
  return key
}

let cache: { signature: string; key: Buffer } | null = null

/** 今の process.env の鍵（値が変わらない間は確かめ直さない） */
export function currentEmailLookupKey(env: Env = process.env): Buffer {
  const signature = [env.EMAIL_LOOKUP_KEY, env.OTP_EVENT_HMAC_KEY, env.VERCEL_ENV, env.NODE_ENV].join("\u0000")
  if (cache?.signature === signature) return cache.key
  const key = resolveEmailLookupKey(env)
  cache = { signature, key }
  return key
}

/** 正規化したアドレスの HMAC（users.email_hash の値）。正規化できないアドレスは null */
export function emailLookupHash(email: string, key: Buffer = currentEmailLookupKey()): string | null {
  const normalized = normalizeEmail(email)
  if (!normalized) return null
  return createHmac("sha256", key).update(normalized).digest("base64url")
}

/** drizzle の db かトランザクション（execute で行の配列を返すもの） */
export interface SqlExecutor {
  execute(query: SQL): PromiseLike<unknown>
}

/**
 * メールアドレスでユーザーの ID を引く。正規化できないアドレスや、いなければ null。
 * email_hash が一致する行を、email_hash が NULL の平文の行より先に返す
 */
export async function findUserIdByEmail(executor: SqlExecutor, email: string): Promise<string | null> {
  const normalized = normalizeEmail(email)
  if (!normalized) return null
  const hash = emailLookupHash(normalized)
  const rows = (await executor.execute(
    sql`SELECT "id" FROM "users" WHERE "email_hash" = ${hash} OR ("email_hash" IS NULL AND "email" = ${normalized}) ORDER BY ("email_hash" IS NULL) LIMIT 1`
  )) as ArrayLike<{ id: string }>
  return rows[0]?.id ?? null
}
