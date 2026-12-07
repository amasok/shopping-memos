import "server-only"
import { Ratelimit, type RatelimitConfig } from "@upstash/ratelimit"
import type { Redis } from "@upstash/redis"
import { getRedis, redisKeyPrefix } from "@/infrastructure/redis/client"
import { createRateLimiter } from "./memory"

/**
 * 回数の制限（#239。design の D1・D5）。
 *
 * - `store: "redis-or-memory"`: Upstash Redis の環境変数があれば Redis（固定窓）で数え、無ければメモリで数える
 * - `store: "memory"`: いつもメモリで数える（`/api/ogp`。ログインしなくても呼べるので Redis の無料枠を守る）
 * - Redis が例外を投げたとき・時間切れ（`reason: "timeout"`）のときは、そのリクエストをメモリで数え、
 *   そのあと 30 秒は Redis を飛ばす。制限なしで通したり、すべて断ったりはしない
 */

export interface RatelimitResult {
  success: boolean
  /** 窓が明ける時刻（ミリ秒） */
  reset: number
  reason?: string
}

/** `@upstash/ratelimit` の使う部分だけ（テストで偽物を渡す） */
export interface RatelimitLike {
  limit(identifier: string): Promise<RatelimitResult>
}

export interface LimiterOptions {
  /** キーの前置きとログに使う名前 */
  name: string
  limit: number
  windowSec: number
  store: "redis-or-memory" | "memory"
  /** Ratelimit の作り方の差し替え（テスト用）。既定は本物の Ratelimit */
  ratelimit?: (config: RatelimitConfig) => RatelimitLike
}

export interface LimitCheck {
  ok: boolean
  /** 窓が明けるまでの秒数（1 以上の整数） */
  retryAfterSec: number
}

export interface Limiter {
  readonly name: string
  check(id: string): Promise<LimitCheck>
  /** テスト用: メモリの回数と Redis の飛ばしを消す */
  reset(): void
}

const REDIS_TIMEOUT_MS = 1000
const SKIP_REDIS_MS = 30_000
const WARN_INTERVAL_MS = 60_000
const MEMORY_MAX_KEYS = 10_000

function toRetryAfterSec(resetAt: number, now: number): number {
  return Math.max(1, Math.ceil((resetAt - now) / 1000))
}

/**
 * ログに出すエラーの説明。名前とメッセージだけにし、さらに秘密や個人の値が入りうる部分を落とす。
 * - UrlError（URL の形の誤り）はメッセージに URL（パスワードを含みうる）がそのまま入るので、名前だけにする
 * - Upstash の API のエラーは `, command was: [...]` にキー（ユーザー ID・IP）が入るので、そこから後ろを切る
 */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error"
  if (error.name === "UrlError") return error.name
  const message = error.message.split(", command was:")[0]
  return `${error.name}: ${message}`
}

export function createLimiter(options: LimiterOptions): Limiter {
  const { name, limit, windowSec, store } = options
  const makeRatelimit = options.ratelimit ?? ((config: RatelimitConfig) => new Ratelimit(config))
  const memory = createRateLimiter({ limit, windowMs: windowSec * 1000, maxKeys: MEMORY_MAX_KEYS })

  let built: { redis: Redis; ratelimit: RatelimitLike } | undefined
  let skipRedisUntil = 0
  let lastWarnAt = -Infinity

  function getRatelimit(): RatelimitLike | null {
    if (store === "memory") return null
    const redis = getRedis()
    if (!redis) return null
    if (!built || built.redis !== redis) {
      built = {
        redis,
        ratelimit: makeRatelimit({
          redis,
          limiter: Ratelimit.fixedWindow(limit, `${windowSec} s`),
          prefix: `${redisKeyPrefix()}rl:${name}`,
          timeout: REDIS_TIMEOUT_MS,
          analytics: false,
        }),
      }
    }
    return built.ratelimit
  }

  function markRedisUnavailable(reason: string) {
    const now = Date.now()
    skipRedisUntil = now + SKIP_REDIS_MS
    if (now - lastWarnAt >= WARN_INTERVAL_MS) {
      lastWarnAt = now
      // エラーの名前とメッセージだけを出す（オブジェクトを丸ごと出すと、URL やトークンが入りうる）
      console.warn(`[rate-limit] Redis unavailable for "${name}"; counting in memory for 30s.`, reason)
    }
  }

  function checkInMemory(id: string): LimitCheck {
    const now = Date.now()
    const { ok, resetAt } = memory.consume(id, now)
    return { ok, retryAfterSec: toRetryAfterSec(resetAt, now) }
  }

  return {
    name,
    async check(id) {
      if (store !== "memory" && Date.now() >= skipRedisUntil) {
        try {
          // クライアントを作るところ（URL の形の誤りなど）で投げても、メモリに戻す
          const ratelimit = getRatelimit()
          if (!ratelimit) return checkInMemory(id)
          const result = await ratelimit.limit(id)
          if (result.reason !== "timeout") {
            return { ok: result.success, retryAfterSec: toRetryAfterSec(result.reset, Date.now()) }
          }
          markRedisUnavailable("timeout")
        } catch (error) {
          markRedisUnavailable(describeError(error))
        }
      }
      return checkInMemory(id)
    },
    reset() {
      memory.reset()
      skipRedisUntil = 0
      lastWarnAt = -Infinity
    },
  }
}
