// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * 保守用の API（#297 段階 3。design D6）。書き戻しの本体（runBackfill）は差し替え、トークン・本文の確かめと、
 * 失敗したときに応答とログに値を出さないことを確かめる（書き戻しそのものは backfill.db.test.ts）
 */

const runBackfill = vi.fn()

vi.mock("@/infrastructure/db/drizzle/client", () => ({ db: {} }))
vi.mock("@/modules/e2ee/infrastructure/e2eeStatus", () => ({ readE2eeStatus: async () => ({ columns: [], users: {} }) }))
vi.mock("@/infrastructure/crypto/backfill", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/infrastructure/crypto/backfill")>()
  return { ...actual, runBackfill: (...args: unknown[]) => runBackfill(...args) }
})

const TOKEN = "maintenance-token-for-tests-0123456789"

async function load() {
  return import("../route")
}

function request(body: unknown, token: string | null = TOKEN, raw?: string): Request {
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (token !== null) headers.authorization = `Bearer ${token}`
  return new Request("http://localhost/api/maintenance/encryption", {
    method: "POST",
    headers,
    body: raw ?? JSON.stringify(body),
  })
}

beforeEach(() => {
  runBackfill.mockReset()
  runBackfill.mockResolvedValue({ action: "encrypt", processed: 1, skipped: 0, failed: {}, remaining: 0 })
  vi.stubEnv("MAINTENANCE_TOKEN", TOKEN)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe("POST /api/maintenance/encryption", () => {
  it("正しいトークンなら、書き戻しを流して件数を返す", async () => {
    const { POST } = await load()
    const res = await POST(request({ action: "encrypt", limit: 50 }))
    expect(res.status).toBe(200)
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(await res.json()).toMatchObject({ processed: 1, remaining: 0 })
    expect(runBackfill).toHaveBeenCalledWith(expect.anything(), "encrypt", { limit: 50 })
  })

  it("limit を省くと既定の件数で流す", async () => {
    const { POST } = await load()
    await POST(request({ action: "status" }))
    expect(runBackfill).toHaveBeenCalledWith(expect.anything(), "status", { limit: undefined })
  })

  describe("トークンが違えば 404 を返す", () => {
    it.each([
      ["違うトークン", "wrong-token-wrong-token-wrong-token-00"],
      ["前後に余分な文字", `${TOKEN}x`],
      ["空のトークン", ""],
    ])("%s", async (_label, token) => {
      const { POST } = await load()
      const res = await POST(request({ action: "encrypt" }, token))
      expect(res.status).toBe(404)
      expect(await res.text()).toBe("")
      expect(runBackfill).not.toHaveBeenCalled()
    })

    it("トークンなし", async () => {
      const { POST } = await load()
      const res = await POST(request({ action: "encrypt" }, null))
      expect(res.status).toBe(404)
      expect(runBackfill).not.toHaveBeenCalled()
    })

    it("Bearer でない形", async () => {
      const { POST } = await load()
      const req = new Request("http://localhost/api/maintenance/encryption", {
        method: "POST",
        headers: { authorization: TOKEN },
        body: JSON.stringify({ action: "encrypt" }),
      })
      expect((await POST(req)).status).toBe(404)
      expect(runBackfill).not.toHaveBeenCalled()
    })

    it("トークンが違えば、本文の形が誤っていても 400 ではなく 404", async () => {
      const { POST } = await load()
      const res = await POST(request({ action: "drop" }, "wrong-token-wrong-token-wrong-token-00"))
      expect(res.status).toBe(404)
    })
  })

  describe("トークンが設定されていなければ API はない", () => {
    it.each([
      ["未設定", undefined],
      ["空", ""],
      ["32 文字未満", "short-token-0123456789-01234567"],
    ])("%s", async (_label, value) => {
      if (value === undefined) vi.stubEnv("MAINTENANCE_TOKEN", undefined as unknown as string)
      else vi.stubEnv("MAINTENANCE_TOKEN", value)
      const { POST } = await load()
      for (const token of [TOKEN, value ?? "", "short-token-0123456789-01234567"]) {
        const res = await POST(request({ action: "status" }, token))
        expect(res.status).toBe(404)
      }
      expect(runBackfill).not.toHaveBeenCalled()
    })

    it("32 文字ちょうどなら API がある", async () => {
      const token = "a".repeat(32)
      vi.stubEnv("MAINTENANCE_TOKEN", token)
      const { POST } = await load()
      expect((await POST(request({ action: "status" }, token))).status).toBe(200)
    })
  })

  describe("形の誤った要求は 400 を返す", () => {
    it.each([
      ["知らない action", { action: "drop" }],
      ["limit が 0", { action: "encrypt", limit: 0 }],
      ["limit が 1001", { action: "encrypt", limit: 1001 }],
      ["limit が小数", { action: "encrypt", limit: 1.5 }],
      ["limit が文字列", { action: "encrypt", limit: "10" }],
      ["action がない", {}],
      ["余分なキー", { action: "status", extra: 1 }],
      ["配列", [{ action: "status" }]],
    ])("%s", async (_label, body) => {
      const { POST } = await load()
      const res = await POST(request(body))
      expect(res.status).toBe(400)
      expect(runBackfill).not.toHaveBeenCalled()
    })

    it("JSON でない本文", async () => {
      const { POST } = await load()
      expect((await POST(request(undefined, TOKEN, "{not json"))).status).toBe(400)
      expect(runBackfill).not.toHaveBeenCalled()
    })

    it("大きすぎる本文", async () => {
      const { POST } = await load()
      const raw = JSON.stringify({ action: "status", pad: "x".repeat(2000) })
      expect((await POST(request(undefined, TOKEN, raw))).status).toBe(400)
      expect(runBackfill).not.toHaveBeenCalled()
    })

    it("limit が 1 と 1000 なら通る", async () => {
      const { POST } = await load()
      expect((await POST(request({ action: "encrypt", limit: 1 }))).status).toBe(200)
      expect((await POST(request({ action: "encrypt", limit: 1000 }))).status).toBe(200)
    })
  })

  it("書き戻しの断り（BackfillRefusedError）は 409 で返す", async () => {
    const { BackfillRefusedError } = await import("@/infrastructure/crypto/backfill")
    runBackfill.mockRejectedValue(new BackfillRefusedError("limit は 1〜1000 の整数にしてください"))
    const { POST } = await load()
    const res = await POST(request({ action: "encrypt" }))
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: "refused" })
  })

  describe("書き戻しが失敗しても応答とログに値を出さない", () => {
    it("Drizzle のエラー（メッセージと params に平文）でも、中身のない 500 とテーブル・列の名前だけのログ", async () => {
      const { BackfillError } = await import("@/infrastructure/crypto/backfill")
      const { errorKind } = await import("@/infrastructure/logging/safeErrorSummary")
      // 本物の書き戻しと同じく、DB のエラーを種類だけに置き換えた BackfillError
      const dbError = Object.assign(new Error('Failed query: UPDATE "items" ...\nparams: 牛乳,secret@example.com'), {
        name: "DrizzleQueryError",
        params: ["牛乳", "secret@example.com"],
        cause: Object.assign(new Error('invalid input syntax: "牛乳"'), { name: "PostgresError", code: "22P02" }),
      })
      runBackfill.mockRejectedValue(new BackfillError("items.name", errorKind(dbError)))
      const log = vi.spyOn(console, "error").mockImplementation(() => {})
      const { POST } = await load()
      const res = await POST(request({ action: "encrypt" }))
      expect(res.status).toBe(500)
      expect(await res.text()).toBe("")
      const logged = log.mock.calls.flat().map(String).join("\n")
      expect(logged).toContain("items.name")
      expect(logged).toContain("DrizzleQueryError")
      expect(logged).toContain("22P02")
      expect(logged).not.toContain("牛乳")
      expect(logged).not.toContain("secret@example.com")
      expect(logged).not.toContain("Failed query")
    })

    it("BackfillError でないエラーも、メッセージと cause を出さない", async () => {
      runBackfill.mockRejectedValue(
        Object.assign(new Error("Failed query: select 牛乳"), { name: "DrizzleQueryError", params: ["牛乳"] })
      )
      const log = vi.spyOn(console, "error").mockImplementation(() => {})
      const { POST } = await load()
      const res = await POST(request({ action: "status" }))
      expect(res.status).toBe(500)
      expect(await res.text()).toBe("")
      const logged = log.mock.calls.flat().map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join("\n")
      expect(logged).toContain("DrizzleQueryError")
      expect(logged).not.toContain("牛乳")
      // ログの引数は文字列 1 つだけ（エラーのオブジェクトをそのまま渡さない）
      for (const call of log.mock.calls) expect(call.every((v) => typeof v === "string")).toBe(true)
    })
  })

  it("GET などほかのメソッドは 404", async () => {
    const route = await load()
    expect(route.GET().status).toBe(404)
    expect(route.PUT().status).toBe(404)
  })
})
