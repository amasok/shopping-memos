import "server-only"
import { Redis } from "@upstash/redis"

/**
 * Upstash Redis への接続（#239）。
 *
 * 環境変数 `UPSTASH_REDIS_REST_URL`・`UPSTASH_REDIS_REST_TOKEN` の両方があるときだけ使う。
 * どちらかが無ければ null（ローカル・CI・E2E。呼び出し側はメモリに戻す）。
 * #61 の Better Auth の secondaryStorage も、ここと redisKeyPrefix() を使う（前置きは `sm:<env>:ba:`）。
 */

let cached: { url: string; token: string; client: Redis } | undefined

export function getRedis(): Redis | null {
  const url = process.env.UPSTASH_REDIS_REST_URL
  const token = process.env.UPSTASH_REDIS_REST_TOKEN
  if (!url || !token) return null
  if (!cached || cached.url !== url || cached.token !== token) {
    // 送り直しは 1 回まで（既定の 5 回だと、障害のあいだ応答が遅れる。design の D5）
    // テレメトリ（実行環境・SDK の版）は送らない
    cached = { url, token, client: new Redis({ url, token, retry: { retries: 1 }, enableTelemetry: false }) }
  }
  return cached.client
}

/**
 * 環境ごとのキーの前置き。本番と Preview は同じ DB を使うので、`VERCEL_ENV` で分ける。
 * Vercel の外（ローカル・CI）は `local`。
 */
export function redisKeyPrefix(): string {
  return `sm:${process.env.VERCEL_ENV || "local"}:`
}
