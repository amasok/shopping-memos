// @vitest-environment node
import { initTRPC, TRPCError } from "@trpc/server"
import { describe, expect, it } from "vitest"
import { httpStatusOf, serverErrorCode } from "@/lib/trpcError"
import { asClient } from "../trpcErrors"

const t = initTRPC.create()
const router = t.router({
  groupKeys: t.router({
    getState: t.procedure.query(() => "ok"),
    start: t.procedure.mutation(() => {
      throw new TRPCError({ code: "CONFLICT", message: "E2EE_GROUP_ALREADY_STARTED" })
    }),
  }),
})

describe("asClient", () => {
  it("成功した答えは、そのまま返す", async () => {
    const { getState } = asClient(router.createCaller({})).groupKeys
    expect(await getState()).toBe("ok")
  })

  it("断りのエラーを、端末のコードがサーバーの答えとして読める", async () => {
    const error: unknown = await asClient(router.createCaller({})).groupKeys.start().catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(TRPCError)
    expect(serverErrorCode(error)).toBe("E2EE_GROUP_ALREADY_STARTED")
    expect(httpStatusOf(error)).toBe(409)
  })
})
