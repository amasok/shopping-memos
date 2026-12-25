// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Limiter } from "@/infrastructure/rate-limit/limiter"

const getSession = vi.hoisted(() => vi.fn())
vi.mock("@/infrastructure/auth/server", () => ({ getAuth: async () => ({ api: { getSession } }) }))

import { createContext, protectedProcedure, router } from "../server"
import { rateLimit, RATE_LIMITED_MESSAGE } from "../middleware/rateLimit"

function stubLimiter(ok: boolean) {
  const check = vi.fn<Limiter["check"]>(async () => ({ ok, retryAfterSec: 10 }))
  const limiter: Limiter = { name: "test", check, reset: vi.fn() }
  return { limiter, check }
}

function makeRouter(limiter: Limiter, by: "user" | "ip") {
  const handler = vi.fn(async () => "done")
  const r = router({ run: protectedProcedure.use(rateLimit(limiter, by)).mutation(handler) })
  return { r, handler }
}

beforeEach(() => {
  vi.resetAllMocks()
})

describe("createContext", () => {
  it("リクエストの x-real-ip から clientIp を入れる", async () => {
    getSession.mockResolvedValue(null)
    const req = new Request("http://localhost/api/trpc/x", {
      headers: { "x-real-ip": "198.51.100.7", "x-forwarded-for": "10.0.0.1" },
    })

    const ctx = await createContext({ req } as never)

    expect(ctx.clientIp).toBe("198.51.100.7")
    expect(ctx.userId).toBeUndefined()
  })

  it("ログイン中ならユーザーと clientIp の両方を入れる", async () => {
    getSession.mockResolvedValue({ user: { id: "user-1", name: "n", email: "e", image: null }, session: { createdAt: new Date() } })
    const req = new Request("http://localhost/api/trpc/x", { headers: { "x-real-ip": "203.0.113.5" } })

    const ctx = await createContext({ req } as never)

    expect(ctx).toMatchObject({ userId: "user-1", clientIp: "203.0.113.5" })
  })

  it("同じ /64 の IPv6 からの要求は同じ clientIp になり、x-real-ip がなければ unknown になる", async () => {
    getSession.mockResolvedValue(null)
    const clientIpOf = async (headers: Record<string, string>) =>
      (await createContext({ req: new Request("http://localhost/api/trpc/x", { headers }) } as never)).clientIp

    const key = await clientIpOf({ "x-real-ip": "2001:db8:1:2::1" })
    expect(await clientIpOf({ "x-real-ip": "2001:DB8:1:2:ffff::9" })).toBe(key)
    expect(await clientIpOf({ "x-real-ip": "2001:db8:1:3::1" })).not.toBe(key)
    expect(await clientIpOf({ "x-vercel-forwarded-for": "203.0.113.5, 10.0.0.1" })).toBe("unknown")
  })
})

describe("rateLimit ミドルウェア", () => {
  it("ログインしていない呼び出しは数えず、UNAUTHORIZED で断る", async () => {
    const { limiter, check } = stubLimiter(true)
    const { r, handler } = makeRouter(limiter, "user")

    await expect(r.createCaller({} as never).run()).rejects.toMatchObject({ code: "UNAUTHORIZED" })
    expect(check).not.toHaveBeenCalled()
    expect(handler).not.toHaveBeenCalled()
  })

  it("ユーザー単位ならユーザー ID で数えて、通れば手続きを動かす", async () => {
    const { limiter, check } = stubLimiter(true)
    const { r, handler } = makeRouter(limiter, "user")

    expect(await r.createCaller({ userId: "user-1", clientIp: "198.51.100.7" } as never).run()).toBe("done")
    expect(check).toHaveBeenCalledWith("user-1")
    expect(handler).toHaveBeenCalled()
  })

  it("IP 単位なら context の clientIp で数える", async () => {
    const { limiter, check } = stubLimiter(true)
    const { r } = makeRouter(limiter, "ip")

    await r.createCaller({ userId: "user-1", clientIp: "198.51.100.7" } as never).run()

    expect(check).toHaveBeenCalledWith("198.51.100.7")
  })

  it("clientIp が無ければ unknown として数える", async () => {
    const { limiter, check } = stubLimiter(true)
    const { r } = makeRouter(limiter, "ip")

    await r.createCaller({ userId: "user-1" } as never).run()

    expect(check).toHaveBeenCalledWith("unknown")
  })

  it("上限を超えたら TOO_MANY_REQUESTS と決めた文言で断り、手続きを動かさない", async () => {
    const { limiter } = stubLimiter(false)
    const { r, handler } = makeRouter(limiter, "user")

    const error = await r.createCaller({ userId: "user-1" } as never).run().catch((e: unknown) => e)

    expect(error).toMatchObject({ code: "TOO_MANY_REQUESTS", message: "リクエストが多すぎます。しばらくしてからお試しください" })
    expect(RATE_LIMITED_MESSAGE).toBe("リクエストが多すぎます。しばらくしてからお試しください")
    expect(handler).not.toHaveBeenCalled()
  })
})
