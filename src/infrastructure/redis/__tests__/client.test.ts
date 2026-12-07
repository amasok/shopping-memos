import { afterEach, describe, expect, it, vi } from "vitest"
import { getRedis, redisKeyPrefix } from "../client"

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("getRedis", () => {
  it("URL が無ければ null を返す", () => {
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "")
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "token")

    expect(getRedis()).toBeNull()
  })

  it("トークンが無ければ null を返す", () => {
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://example.upstash.io")
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "")

    expect(getRedis()).toBeNull()
  })

  it("両方あればクライアントを作り、同じ設定なら使い回す", () => {
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://example.upstash.io")
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "token")

    const first = getRedis()

    expect(first).not.toBeNull()
    expect(getRedis()).toBe(first)
  })
})

describe("redisKeyPrefix", () => {
  it("本番と Preview のキーの前置きは分かれる", () => {
    vi.stubEnv("VERCEL_ENV", "production")
    const production = redisKeyPrefix()
    vi.stubEnv("VERCEL_ENV", "preview")
    const preview = redisKeyPrefix()

    expect(production).toBe("sm:production:")
    expect(preview).toBe("sm:preview:")
  })

  it("VERCEL_ENV が無ければ local にする", () => {
    vi.stubEnv("VERCEL_ENV", "")

    expect(redisKeyPrefix()).toBe("sm:local:")
  })
})
