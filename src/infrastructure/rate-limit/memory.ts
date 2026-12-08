/**
 * 固定ウィンドウ方式の簡易レート制限（メモリ内）。
 *
 * サーバーレス環境ではインスタンスごとにカウントされるため、実効上限は「limit × インスタンス数」になる。
 * `/api/ogp` はいつもこれで数える（主な防御は Vercel WAF）。tRPC の制限は Redis が使えないときにこれへ戻る（#239）。
 */

interface Entry {
  count: number
  resetAt: number
}

export interface RateLimiterOptions {
  limit: number
  windowMs: number
  /** 保持するキー数の上限（メモリ使用量の上限） */
  maxKeys: number
}

export interface ConsumeResult {
  /** 許可するなら true */
  ok: boolean
  /** 今の窓が明ける時刻（ミリ秒） */
  resetAt: number
}

export interface RateLimiter {
  /** 呼ぶたびに 1 回分を消費する */
  consume(key: string, now?: number): ConsumeResult
  reset(): void
}

export function createRateLimiter({ limit, windowMs, maxKeys }: RateLimiterOptions): RateLimiter {
  const entries = new Map<string, Entry>()

  function evict(now: number) {
    for (const [key, entry] of entries) {
      if (entry.resetAt <= now) entries.delete(key)
    }
    // それでも多ければ古いキー（挿入順の先頭）から捨てる
    while (entries.size >= maxKeys) {
      const oldest = entries.keys().next().value
      if (oldest === undefined) break
      entries.delete(oldest)
    }
  }

  return {
    consume(key, now = Date.now()) {
      const entry = entries.get(key)
      if (!entry || entry.resetAt <= now) {
        if (!entry && entries.size >= maxKeys) evict(now)
        entries.delete(key)
        const resetAt = now + windowMs
        entries.set(key, { count: 1, resetAt })
        return { ok: true, resetAt }
      }
      if (entry.count >= limit) return { ok: false, resetAt: entry.resetAt }
      entry.count++
      return { ok: true, resetAt: entry.resetAt }
    },
    reset() {
      entries.clear()
    },
  }
}
