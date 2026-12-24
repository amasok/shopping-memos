// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fetchRequestHandler } from "@trpc/server/adapters/fetch"
import superjson from "superjson"

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))

import type { Limiter } from "@/infrastructure/rate-limit/limiter"
import { z } from "@/shared/schemas/z"
import { rateLimit } from "../middleware/rateLimit"
import { freshSessionProcedure, protectedProcedure, router } from "../server"

/** 画面が思っている利用者の照合を、protectedProcedure がすること（#388） */
const ME = "user-1"
const CHANGED = { code: "UNAUTHORIZED", message: "SESSION_USER_CHANGED" }
const work = vi.fn((input: unknown) => ({ input: input ?? null }))
const check = vi.fn(async () => ({ ok: true, retryAfterSec: 1 }))
const limiter: Limiter = { name: "test", check, reset: () => {} }
const schema = z.object({ expectedUserId: z.string().max(100).optional(), n: z.number().optional() }).strict().optional()

const testRouter = router({
  /** 照合を手で書いていない手続き */
  write: protectedProcedure.use(rateLimit(limiter, "user")).input(schema).mutation(({ input }) => work(input)),
  fresh: freshSessionProcedure.input(schema).mutation(({ input }) => work(input)),
  nested: protectedProcedure
    .input(z.object({ encryption: z.object({ expectedUserId: z.string().optional() }).optional() }))
    .mutation(({ input }) => work(input)),
  noInput: protectedProcedure.mutation(() => work(undefined)),
})
const caller = testRouter.createCaller({ userId: ME })

beforeEach(() => vi.clearAllMocks())

describe("expectedUserId の照合（#299・#388）", () => {
  it("違えば、回数の制限を使わず、処理も動かさずに断る", async () => {
    await expect(caller.write({ expectedUserId: "user-2" })).rejects.toMatchObject(CHANGED)
    await expect(caller.nested({ encryption: { expectedUserId: "user-2" } })).rejects.toMatchObject(CHANGED)
    expect(check).not.toHaveBeenCalled()
    expect(work).not.toHaveBeenCalled()
  })

  it("同じか、省略していれば通す", async () => {
    await caller.write({ expectedUserId: ME })
    await caller.write({ expectedUserId: undefined })
    await caller.write({})
    await caller.write()
    await caller.nested({})
    await caller.nested({ encryption: { expectedUserId: ME } })
    await caller.noInput()
    expect(work).toHaveBeenCalledTimes(7)
  })

  it.each(["", " user-1", "USER-1", "user-1\u0000", "x".repeat(101), "x".repeat(100_000)])(
    "違う文字列（%#）は、形の正しさによらず断る",
    async (expectedUserId) => {
      await expect(caller.write({ expectedUserId })).rejects.toMatchObject(CHANGED)
      expect(work).not.toHaveBeenCalled()
    }
  )

  it.each([[null], [1], [true], [[ME]], [{ id: ME }], [new Date()], [new Map([["expectedUserId", "user-2"]])]])(
    "文字列でない expectedUserId（%#）は、今までどおり入力の検証が断る",
    async (expectedUserId) => {
      await expect(caller.write({ expectedUserId } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" })
      expect(work).not.toHaveBeenCalled()
    }
  )

  it.each([[null], ["user-2"], [1], [["user-2"]]])("object でない入力（%j）は、入力の検証が断る", async (input) => {
    await expect(caller.write(input as never)).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(caller.nested({ encryption: input } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(work).not.toHaveBeenCalled()
  })

  it("ログインの確認が先で、直近のログインの確認より前に照合する", async () => {
    const input = { expectedUserId: "user-2" }
    await expect(testRouter.createCaller({}).write(input)).rejects.toMatchObject({ code: "UNAUTHORIZED", message: "ログインが必要です" })
    await expect(caller.fresh(input)).rejects.toMatchObject(CHANGED)
    await expect(caller.fresh({ expectedUserId: ME })).rejects.toMatchObject({ code: "FORBIDDEN" })
  })

  describe("HTTP の要求", () => {
    async function post(path: string, body: string) {
      const res = await fetchRequestHandler({
        endpoint: "/api/trpc",
        req: new Request(`http://localhost/api/trpc/${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
        router: testRouter,
        createContext: () => ({ userId: ME }),
      })
      return (await res.json()) as unknown
    }
    const ok = (input: unknown) => ({ result: { data: { json: { input } } } })
    const failed = (code: string, message?: string) => ({
      error: { json: { ...(message && { message }), data: { code } } },
    })

    it("本文の expectedUserId を照合し、入力はそのまま処理に届く", async () => {
      expect(await post("write", superjson.stringify({ expectedUserId: "user-2" }))).toMatchObject(
        failed("UNAUTHORIZED", "SESSION_USER_CHANGED")
      )
      expect(await post("write", superjson.stringify({ expectedUserId: ME, n: 1 }))).toMatchObject(
        ok({ expectedUserId: ME, n: 1 })
      )
    })

    it("まとめて送った呼び出しは、1 つずつ照合する", async () => {
      const body = JSON.stringify({
        0: superjson.serialize({ expectedUserId: "user-2" }),
        1: superjson.serialize({ expectedUserId: ME }),
        2: superjson.serialize(undefined),
      })
      expect(await post("write,write,noInput?batch=1", body)).toMatchObject([
        failed("UNAUTHORIZED", "SESSION_USER_CHANGED"), ok({ expectedUserId: ME }), ok(null),
      ])
    })

    it("壊れた JSON は、入力を取る手続きだけが BAD_REQUEST で断る", async () => {
      expect(await post("write,noInput?batch=1", "{")).toMatchObject([failed("BAD_REQUEST"), ok(null)])
      expect(work).toHaveBeenCalledTimes(1)
    })
  })
})
