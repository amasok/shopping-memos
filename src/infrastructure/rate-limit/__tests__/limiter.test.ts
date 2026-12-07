import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Ratelimit } from "@upstash/ratelimit"
import type { RatelimitConfig } from "@upstash/ratelimit"
import { createLimiter, describeError, type RatelimitLike, type RatelimitResult } from "../limiter"

const WINDOW_MS = 60_000

function withRedisEnv() {
  vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://example.upstash.io")
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "token")
}

/** limit() の答えを決めて返す偽物 */
function fakeRatelimit(answer: () => RatelimitResult | Promise<RatelimitResult>) {
  const limit = vi.fn<RatelimitLike["limit"]>(async () => answer())
  const ratelimit: RatelimitLike = { limit }
  return { ratelimit, limit, factory: vi.fn<(config: RatelimitConfig) => RatelimitLike>(() => ratelimit) }
}

/** キーごとに回数を持つ偽物（2 つの limiter で共有して、合わせて数えることを確かめる） */
function countingRatelimit(max: number): RatelimitLike {
  const counts = new Map<string, number>()
  return {
    async limit(id) {
      const n = (counts.get(id) ?? 0) + 1
      counts.set(id, n)
      return { success: n <= max, reset: Date.now() + WINDOW_MS }
    },
  }
}

const base = { name: "syncPush", limit: 2, windowSec: 60, store: "redis-or-memory" as const }

let warn: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-12-08T00:00:00Z"))
  warn = vi.spyOn(console, "warn").mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe("createLimiter: 数える場所", () => {
  it("環境変数が無いときは Redis に接続せず、メモリで数えて上限を超えた分を断る", async () => {
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "")
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "token")
    const fake = fakeRatelimit(() => ({ success: true, reset: Date.now() + WINDOW_MS }))
    const limiter = createLimiter({ ...base, ratelimit: fake.factory })

    const results = [await limiter.check("u1"), await limiter.check("u1"), await limiter.check("u1")]

    expect(results.map((r) => r.ok)).toEqual([true, true, false])
    expect(fake.factory).not.toHaveBeenCalled()
    expect(fake.limit).not.toHaveBeenCalled()
  })

  it("環境変数があるときは、メモリの回数が上限前でも Redis の「上限」で断る", async () => {
    withRedisEnv()
    const fake = fakeRatelimit(() => ({ success: false, reset: Date.now() + 30_000 }))
    const limiter = createLimiter({ ...base, ratelimit: fake.factory })

    const result = await limiter.check("u1")

    expect(result).toEqual({ ok: false, retryAfterSec: 30 })
    expect(fake.limit).toHaveBeenCalledWith("u1")
  })

  it("Redis の判定が「通す」なら、メモリの回数は増えない", async () => {
    withRedisEnv()
    let fail = false
    const fake = fakeRatelimit(() => {
      if (fail) throw new Error("down")
      return { success: true, reset: Date.now() + WINDOW_MS }
    })
    const limiter = createLimiter({ ...base, ratelimit: fake.factory })
    for (let i = 0; i < 5; i++) expect((await limiter.check("u1")).ok).toBe(true)

    // Redis が落ちてメモリに戻ったとき、メモリの回数は 0 から始まる
    fail = true
    expect((await limiter.check("u1")).ok).toBe(true)
    expect((await limiter.check("u1")).ok).toBe(true)
    expect((await limiter.check("u1")).ok).toBe(false)
  })

  it("同じ Redis を使う 2 つの limiter は合わせて数える", async () => {
    withRedisEnv()
    const shared = countingRatelimit(2)
    const a = createLimiter({ ...base, ratelimit: () => shared })
    const b = createLimiter({ ...base, ratelimit: () => shared })

    expect((await a.check("u1")).ok).toBe(true)
    expect((await b.check("u1")).ok).toBe(true)
    expect((await a.check("u1")).ok).toBe(false)
    expect((await b.check("u2")).ok).toBe(true)
  })

  it("store が memory なら、環境変数があっても Redis を使わない", async () => {
    withRedisEnv()
    const fake = fakeRatelimit(() => ({ success: true, reset: Date.now() + WINDOW_MS }))
    const limiter = createLimiter({ ...base, store: "memory", ratelimit: fake.factory })

    const results = [await limiter.check("ip"), await limiter.check("ip"), await limiter.check("ip")]

    expect(results.map((r) => r.ok)).toEqual([true, true, false])
    expect(fake.factory).not.toHaveBeenCalled()
  })

  it("Ratelimit を固定窓・timeout 1000・analytics なし・環境の前置き付きで作る", async () => {
    withRedisEnv()
    vi.stubEnv("VERCEL_ENV", "production")
    const fixedWindow = vi.spyOn(Ratelimit, "fixedWindow")
    const fake = fakeRatelimit(() => ({ success: true, reset: Date.now() + WINDOW_MS }))
    const limiter = createLimiter({ ...base, limit: 60, windowSec: 60, ratelimit: fake.factory })

    await limiter.check("u1")
    await limiter.check("u1")

    expect(fixedWindow).toHaveBeenCalledWith(60, "60 s")
    expect(fake.factory).toHaveBeenCalledTimes(1)
    const config = fake.factory.mock.calls[0][0]
    expect(config).toMatchObject({ timeout: 1000, analytics: false, prefix: "sm:production:rl:syncPush" })
    expect(config.limiter).toBe(fixedWindow.mock.results[0].value)
    expect(config.redis).toBeDefined()
  })

  it("factory を渡さなければ本物の Ratelimit で Redis に問い合わせ、失敗したらメモリに戻る", async () => {
    vi.useRealTimers()
    withRedisEnv()
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new TypeError("fetch failed")
    })
    vi.stubGlobal("fetch", fetchMock)
    try {
      const limiter = createLimiter(base)

      expect((await limiter.check("u1")).ok).toBe(true)
      expect(fetchMock).toHaveBeenCalled()
      expect(String(fetchMock.mock.calls[0][0])).toContain("example.upstash.io")
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe("createLimiter: Redis が使えないとき", () => {
  it("Redis がエラーのときはメモリで数えて判定し、ログに警告を出す", async () => {
    withRedisEnv()
    const fake = fakeRatelimit(() => {
      throw Object.assign(new TypeError("fetch failed"), { secret: "https://token@example" })
    })
    const limiter = createLimiter({ ...base, ratelimit: fake.factory })

    const results = [await limiter.check("u1"), await limiter.check("u1"), await limiter.check("u1")]

    expect(results.map((r) => r.ok)).toEqual([true, true, false])
    expect(warn).toHaveBeenCalledTimes(1)
    const logged = warn.mock.calls[0].map(String).join(" ")
    expect(logged).toContain("TypeError")
    expect(logged).toContain("fetch failed")
    expect(logged).not.toContain("token@example")
    // エラーのオブジェクトを丸ごと渡さない
    expect(warn.mock.calls[0].every((arg: unknown) => typeof arg === "string")).toBe(true)
  })

  it("Redis が時間切れで返ったときは、時間切れの「通す」を使わずメモリで判定する", async () => {
    withRedisEnv()
    const fake = fakeRatelimit(() => ({ success: true, reset: 0, reason: "timeout" }))
    const limiter = createLimiter({ ...base, limit: 1, ratelimit: fake.factory })

    expect((await limiter.check("u1")).ok).toBe(true)
    // 2 回目は 30 秒の飛ばしの中なのでメモリで数え、上限を超える
    const second = await limiter.check("u1")

    expect(second.ok).toBe(false)
    expect(second.retryAfterSec).toBe(60)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it("31 秒後にまた時間切れなら、メモリの続きの回数で判定する", async () => {
    withRedisEnv()
    const fake = fakeRatelimit(() => ({ success: true, reset: 0, reason: "timeout" }))
    const limiter = createLimiter({ ...base, limit: 1, ratelimit: fake.factory })

    await limiter.check("u1")
    vi.advanceTimersByTime(31_000)
    // 31 秒後は Redis にまた問い合わせるが、また時間切れ → メモリの 2 回目で断る
    const result = await limiter.check("u1")

    expect(fake.limit).toHaveBeenCalledTimes(2)
    expect(result.ok).toBe(false)
  })

  it("Redis が使えなかったあと 30 秒は Redis に問い合わせず、31 秒後は問い合わせる", async () => {
    withRedisEnv()
    let fail = true
    const fake = fakeRatelimit(() => {
      if (fail) throw new Error("down")
      return { success: true, reset: Date.now() + WINDOW_MS }
    })
    const limiter = createLimiter({ ...base, limit: 100, ratelimit: fake.factory })

    await limiter.check("u1")
    expect(fake.limit).toHaveBeenCalledTimes(1)
    fail = false

    vi.advanceTimersByTime(10_000)
    await limiter.check("u1")
    expect(fake.limit).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(21_000)
    await limiter.check("u1")
    expect(fake.limit).toHaveBeenCalledTimes(2)
  })

  it("警告は 1 分に 1 回まで", async () => {
    withRedisEnv()
    const fake = fakeRatelimit(() => {
      throw new Error("down")
    })
    const limiter = createLimiter({ ...base, limit: 100, ratelimit: fake.factory })

    await limiter.check("u1")
    vi.advanceTimersByTime(31_000)
    await limiter.check("u1")
    expect(fake.limit).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(30_000)
    await limiter.check("u1")
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it("reset でメモリの回数と Redis の飛ばしを消す", async () => {
    withRedisEnv()
    let fail = true
    const fake = fakeRatelimit(() => {
      if (fail) throw new Error("down")
      return { success: true, reset: Date.now() + WINDOW_MS }
    })
    const limiter = createLimiter({ ...base, limit: 1, ratelimit: fake.factory })
    await limiter.check("u1")
    fail = false

    limiter.reset()
    await limiter.check("u1")

    expect(fake.limit).toHaveBeenCalledTimes(2)
  })
})

describe("createLimiter: 設定の誤り (#239 のレビュー)", () => {
  it("URL の形が誤っていても（rediss://）、例外にせずメモリで判定し、URL をログに出さない", async () => {
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "rediss://default:secret-password@example.upstash.io:6379")
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "token")
    const limiter = createLimiter({ ...base, limit: 1 })

    expect(await limiter.check("u1")).toEqual({ ok: true, retryAfterSec: 60 })
    expect((await limiter.check("u1")).ok).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    const logged = warn.mock.calls[0].map(String).join(" ")
    expect(logged).toContain("UrlError")
    expect(logged).not.toContain("secret-password")
    expect(logged).not.toContain("example.upstash.io")
  })
})

describe("describeError", () => {
  it("Upstash のコマンドの部分（キーにユーザー ID や IP が入る）を落とす", () => {
    const error = new Error('ERR max requests limit exceeded, command was: ["EVALSHA","abc","1","sm:production:rl:syncPush:user-1:123"]')
    error.name = "UpstashError"

    expect(describeError(error)).toBe("UpstashError: ERR max requests limit exceeded")
  })

  it("Error でなければ中身を出さない", () => {
    expect(describeError("https://secret@example")).toBe("unknown error")
  })
})

describe("createLimiter: 待つ秒数", () => {
  it("メモリで断るときは窓が明けるまでの秒数（切り上げ）を返す", async () => {
    const limiter = createLimiter({ ...base, store: "memory", limit: 1 })
    await limiter.check("ip")
    vi.advanceTimersByTime(20_500)

    expect(await limiter.check("ip")).toEqual({ ok: false, retryAfterSec: 40 })
  })

  it("Redis の reset が過ぎていても 1 秒以上を返す", async () => {
    withRedisEnv()
    const fake = fakeRatelimit(() => ({ success: false, reset: Date.now() - 1000 }))
    const limiter = createLimiter({ ...base, ratelimit: fake.factory })

    expect(await limiter.check("u1")).toEqual({ ok: false, retryAfterSec: 1 })
  })
})
