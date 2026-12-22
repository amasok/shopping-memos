// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * 調査用の API（#306 の design D7）のトークン・本文の確かめと、応答・ログに値を出さないこと。
 * 記録と読み出しの本体（viewAuthRecords）は差し替える（実 DB を通す確かめは auth-records.db.test.ts）
 */

const viewAuthRecords = vi.fn()

vi.mock("@/infrastructure/db/drizzle/client", () => ({ db: {} }))
vi.mock("@/modules/identity/infrastructure/authRecordReader", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/identity/infrastructure/authRecordReader")>()
  return { ...actual, viewAuthRecords: (...args: unknown[]) => viewAuthRecords(...args) }
})

const TOKEN = "investigation-token-for-tests-0123456789"
const MAINTENANCE = "maintenance-token-for-tests-0123456789"
const EMAIL = "taro@example.com"
const REASON = "身に覚えのないログインの問い合わせ"
const CURSOR = "2026-12-01T01:02:03.456789~row-1"

async function post(body: unknown, { token = TOKEN, raw }: { token?: string | null; raw?: string } = {}) {
  const { POST } = await import("../route")
  const headers: Record<string, string> = { "content-type": "application/json", "x-real-ip": "203.0.113.9" }
  if (token !== null) headers.authorization = `Bearer ${token}`
  return POST(
    new Request("http://localhost/api/maintenance/auth-records", {
      method: "POST",
      headers,
      body: raw ?? JSON.stringify(body),
    })
  )
}

beforeEach(() => {
  viewAuthRecords.mockReset()
  viewAuthRecords.mockResolvedValue({ recentViews: { count: 0, lastAt: null } })
  vi.stubEnv("AUTH_INVESTIGATION_TOKEN", TOKEN)
  vi.stubEnv("MAINTENANCE_TOKEN", MAINTENANCE)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe("POST /api/maintenance/auth-records", () => {
  it("正しいトークンなら、正規化したアドレス・理由・要求元の IP で記録を読む", async () => {
    const res = await post({ email: " Taro@Example.com ", reason: ` ${REASON} ` })
    expect(res.status).toBe(200)
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(await res.json()).toEqual({ found: true, recentViews: { count: 0, lastAt: null } })
    expect(viewAuthRecords).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        email: EMAIL,
        emailHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        reason: REASON,
        ip: "203.0.113.9",
      }),
      expect.any(Date)
    )
  })

  it("MAINTENANCE_TOKEN が未設定でも使える", async () => {
    vi.stubEnv("MAINTENANCE_TOKEN", undefined)
    expect((await post({ email: EMAIL, reason: REASON })).status).toBe(200)
  })

  it("section と cursor を渡すと、読んだ cursor で続きを取る", async () => {
    await post({ email: EMAIL, reason: REASON, section: "logins", cursor: CURSOR })
    expect(viewAuthRecords.mock.calls[0][1]).toMatchObject({
      section: "logins",
      cursor: { at: "2026-12-01T01:02:03.456789", id: "row-1" },
    })
  })

  describe("調査用のトークンがないか違えば 404 を返す", () => {
    it.each<[string, string | undefined, string | null]>([
      ["未設定", undefined, TOKEN],
      ["空", "", ""],
      ["32 文字未満", "short-token-0123456789-01234567", "short-token-0123456789-01234567"],
      ["MAINTENANCE_TOKEN と同じ値", MAINTENANCE, MAINTENANCE],
      ["MAINTENANCE_TOKEN と空白だけが違う値", ` ${MAINTENANCE}`, MAINTENANCE],
      ["要求のトークンが違う", TOKEN, "wrong-token-wrong-token-wrong-token-00"],
      ["要求のトークンが書き戻しのトークン", TOKEN, MAINTENANCE],
      ["要求にトークンがない", TOKEN, null],
    ])("%s", async (_label, configured, token) => {
      vi.stubEnv("AUTH_INVESTIGATION_TOKEN", configured)
      for (const body of [{ email: EMAIL, reason: REASON }, {}]) {
        const res = await post(body, { token })
        expect(res.status).toBe(404)
        expect(await res.text()).toBe("")
      }
      expect(viewAuthRecords).not.toHaveBeenCalled()
    })
  })

  it("調査用のトークンでは書き戻しの API を使えない", async () => {
    const { POST } = await import("../../encryption/route")
    const res = await POST(
      new Request("http://localhost/api/maintenance/encryption", {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ action: "status" }),
      })
    )
    expect(res.status).toBe(404)
  })

  describe("形の誤った要求は断る", () => {
    const valid = { email: EMAIL, reason: REASON }
    it.each<[string, unknown]>([
      ["理由がない", { email: EMAIL }],
      ["理由が空", { ...valid, reason: "" }],
      ["理由が空白だけ", { ...valid, reason: " \n " }],
      ["理由が 201 文字", { ...valid, reason: "あ".repeat(201) }],
      ["アドレスの形でない", { ...valid, email: "taro" }],
      ["アドレスが文字列でない", { ...valid, email: { $ne: "" } }],
      ["知らない section", { ...valid, section: "users" }],
      ["section のない cursor", { ...valid, cursor: CURSOR }],
      ["cursor の形が違う", { ...valid, section: "logins", cursor: "' OR 1=1 --" }],
      ["cursor の日付がない日", { ...valid, section: "logins", cursor: "2026-02-30T00:00:00.000000~a" }],
      ["cursor の時刻がない時刻", { ...valid, section: "logins", cursor: "2026-02-01T25:00:00.000000~a" }],
      ["知らない項目", { ...valid, userId: "u1" }],
    ])("%s", async (_label, body) => {
      const res = await post(body)
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: "bad-request" })
      expect(viewAuthRecords).not.toHaveBeenCalled()
    })

    it.each([
      ["JSON でない", "email=taro"],
      ["大きすぎる", JSON.stringify({ ...valid, pad: "x".repeat(5000) })],
    ])("%s", async (_label, raw) => {
      expect((await post(null, { raw })).status).toBe(400)
      expect(viewAuthRecords).not.toHaveBeenCalled()
    })

    it("理由が 200 文字ちょうどなら通る", async () => {
      expect((await post({ ...valid, reason: "あ".repeat(200) })).status).toBe(200)
    })
  })

  it("いない利用者なら found が false で、ログにアドレスも理由も出さない", async () => {
    viewAuthRecords.mockResolvedValue(null)
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const res = await post({ email: EMAIL, reason: REASON })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ found: false })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/taro|身に覚え|203\.0/)
  })

  it("失敗したら中身のない 500 を返し、ログには種類だけを出す", async () => {
    viewAuthRecords.mockRejectedValue(new Error(`Failed query: params: ${EMAIL},${REASON},203.0.113.9`))
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const res = await post({ email: EMAIL, reason: REASON })
    expect(res.status).toBe(500)
    expect(await res.text()).toBe("")
    expect(error).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/taro|身に覚え|203\.0/)
  })

  it("POST 以外は 404", async () => {
    const { GET, PUT, PATCH, DELETE } = await import("../route")
    for (const handler of [GET, PUT, PATCH, DELETE]) expect(handler().status).toBe(404)
  })
})
