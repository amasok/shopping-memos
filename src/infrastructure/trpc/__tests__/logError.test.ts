// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest"
import { TRPCError } from "@trpc/server"
import { DrizzleQueryError } from "drizzle-orm"
import { logTrpcError } from "../logError"

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

function logged(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.flat().map((v: unknown) => (typeof v === "string" ? v : JSON.stringify(v))).join("\n")
}

describe("logTrpcError（tRPC の onError）", () => {
  it("DB のエラーは、error.cause の params と SQL をログに出さない", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    const cause = new DrizzleQueryError('insert into "items" ("name") values ($1)', ["牛乳", "secret@example.com"])
    const error = new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: cause.message, cause })
    logTrpcError({ path: "catalog.items.create", error })
    const text = logged(log)
    expect(text).toContain("catalog.items.create")
    expect(text).toContain("INTERNAL_SERVER_ERROR")
    expect(text).toContain("DrizzleQueryError")
    expect(text).not.toContain("牛乳")
    expect(text).not.toContain("secret@example.com")
    expect(text).not.toContain("insert into")
    // エラーのオブジェクトをそのまま渡さない（console がメッセージと cause を展開するため）
    for (const call of log.mock.calls) expect(call.every((v) => typeof v === "string")).toBe(true)
  })

  it("DB でない予期しないエラーはメッセージも出す", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    const cause = new TypeError("x is not a function")
    logTrpcError({ path: "p", error: new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: cause.message, cause }) })
    expect(logged(log)).toContain("x is not a function")
  })

  it("本番では、意図して投げたエラーは出さない", () => {
    vi.stubEnv("NODE_ENV", "production")
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    logTrpcError({ path: "p", error: new TRPCError({ code: "NOT_FOUND", message: "なし" }) })
    expect(log).not.toHaveBeenCalled()
  })

  it("開発中は、意図して投げたエラーも出す", () => {
    vi.stubEnv("NODE_ENV", "development")
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    logTrpcError({ path: "p", error: new TRPCError({ code: "NOT_FOUND", message: "グループがない" }) })
    expect(logged(log)).toContain("グループがない")
  })
})
