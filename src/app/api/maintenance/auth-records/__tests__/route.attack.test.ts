// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { flushPromises } from "@/test/settle"

/**
 * 調査用の API（#306 の design D7）を壊しにいくテスト: トークンの形、本文の不正な入力、
 * 閲覧の記録より先に読まないこと
 */

const viewAuthRecords = vi.fn()

vi.mock("@/infrastructure/db/drizzle/client", () => ({ db: {} }))
vi.mock("@/modules/identity/infrastructure/authRecordReader", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/identity/infrastructure/authRecordReader")>()
  return { ...actual, viewAuthRecords: (...args: unknown[]) => viewAuthRecords(...args) }
})

const TOKEN = "investigation-token-for-tests-0123456789"
const EMAIL = "taro@example.com"
const VALID = { email: EMAIL, reason: "問い合わせ" }

async function send(raw: string, authorization: string | null = `Bearer ${TOKEN}`) {
  const { POST } = await import("../route")
  return POST(
    new Request("http://localhost/api/maintenance/auth-records", {
      method: "POST",
      headers: authorization === null ? {} : { authorization },
      body: raw,
    })
  )
}
const post = (body: unknown) => send(JSON.stringify(body))

beforeEach(() => {
  viewAuthRecords.mockReset()
  viewAuthRecords.mockResolvedValue({ recentViews: { count: 0, lastAt: null } })
  vi.stubEnv("AUTH_INVESTIGATION_TOKEN", TOKEN)
  vi.stubEnv("MAINTENANCE_TOKEN", "maintenance-token-for-tests-0123456789")
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe("トークンの確かめの迂回", () => {
  it.each([
    ["Bearer がない", TOKEN],
    ["小文字の bearer", `bearer ${TOKEN}`],
    ["Basic", `Basic ${TOKEN}`],
    ["空白が 2 つ", `Bearer  ${TOKEN}`],
    ["タブ区切り", `Bearer\t${TOKEN}`],
    ["後ろに余分な文字", `Bearer ${TOKEN}x`],
    ["1 文字足りない", `Bearer ${TOKEN.slice(0, -1)}`],
    ["2 つのトークンを並べる", `Bearer ${TOKEN}, Bearer ${TOKEN}`],
    ["Bearer だけ", "Bearer "],
  ])("%s は 404", async (_label, header) => {
    expect((await send(JSON.stringify(VALID), header)).status).toBe(404)
    expect(viewAuthRecords).not.toHaveBeenCalled()
  })

  it.each([
    [31, 404],
    [32, 200],
  ])("%i 文字のトークンは %i", async (length, status) => {
    const token = "t".repeat(length)
    vi.stubEnv("AUTH_INVESTIGATION_TOKEN", token)
    expect((await send(JSON.stringify(VALID), `Bearer ${token}`)).status).toBe(status)
  })

  it.each([
    ["調査用の後ろに改行", `${TOKEN}\n`, TOKEN],
    ["書き戻しの後ろに改行", TOKEN, `${TOKEN}\n`],
  ])("改行だけが違う 2 つのトークンは 404（%s）", async (_label, investigation, maintenance) => {
    vi.stubEnv("AUTH_INVESTIGATION_TOKEN", investigation)
    vi.stubEnv("MAINTENANCE_TOKEN", maintenance)
    expect((await post(VALID)).status).toBe(404)
  })
})

describe("不正な本文は 500 にせず 400 にする", () => {
  const paged = { ...VALID, section: "logins" }
  const at = "2026-12-01T00:00:00.000000"

  it.each<[string, unknown]>([
    ["null", null],
    ["配列", [VALID]],
    ["文字列", "x"],
    ["数値", 1],
    ["email が配列", { ...VALID, email: [EMAIL] }],
    ["email に NUL", { ...VALID, email: "ta\u0000ro@example.com" }],
    ["email に改行", { ...VALID, email: "taro@example.com\nx@example.com" }],
    ["email が長すぎる", { ...VALID, email: `${"a".repeat(300)}@example.com` }],
    ["reason が数値", { ...VALID, reason: 1 }],
    ["reason が絵文字 201 個", { ...VALID, reason: "😀".repeat(201) }],
    ["section が __proto__", { ...VALID, section: "__proto__" }],
    ["section が constructor", { ...VALID, section: "constructor" }],
    ["section が null", { ...VALID, section: null }],
    ["cursor が数値", { ...paged, cursor: 1 }],
    ["cursor が null", { ...paged, cursor: null }],
    ["cursor が空", { ...paged, cursor: "" }],
    ["cursor の id がない", { ...paged, cursor: `${at}~` }],
    ["cursor の id が 129 文字", { ...paged, cursor: `${at}~${"a".repeat(129)}` }],
    ["cursor の id に引用符", { ...paged, cursor: `${at}~a'b` }],
    ["cursor の id に NUL", { ...paged, cursor: `${at}~a\u0000` }],
    ["cursor の後ろに改行", { ...paged, cursor: `${at}~a\n` }],
    ["cursor の年が 1999", { ...paged, cursor: "1999-12-01T00:00:00.000000~a" }],
    ["cursor の月が 13", { ...paged, cursor: "2026-13-01T00:00:00.000000~a" }],
    ["cursor の時が 24", { ...paged, cursor: "2026-12-01T24:00:00.000000~a" }],
    ["cursor の秒が 60", { ...paged, cursor: "2026-12-01T00:00:60.000000~a" }],
    ["cursor がうるう年でない 2/29", { ...paged, cursor: "2026-02-29T00:00:00.000000~a" }],
  ])("%s", async (_label, body) => {
    expect((await post(body)).status).toBe(400)
    expect(viewAuthRecords).not.toHaveBeenCalled()
  })

  it("深すぎる JSON や __proto__ の項目でも 500 にならない", async () => {
    expect((await send(`${"[".repeat(2000)}${"]".repeat(2000)}`)).status).toBe(400)
    const raw = `{"__proto__":{"section":"logins"},"email":"${EMAIL}","reason":"r"}`
    const res = await send(raw)
    expect([200, 400]).toContain(res.status)
    if (res.status === 200) expect(viewAuthRecords.mock.calls[0][1].section).toBeUndefined()
  })

  it("全角のアドレスは正規化して照合する", async () => {
    expect((await post({ ...VALID, email: "Ｔａｒｏ＠example.com" })).status).toBe(200)
    expect(viewAuthRecords.mock.calls[0][1].email).toBe(EMAIL)
  })

  it("本文の大きさは文字数でなくバイト数で数える", async () => {
    const raw = JSON.stringify(VALID)
    const padded = (bytes: number) => raw + " ".repeat(bytes - Buffer.byteLength(raw))
    expect((await send(padded(4096))).status).toBe(200)
    expect((await send(padded(4097))).status).toBe(400)
  })
})

describe("閲覧の記録と読み出しの順番", () => {
  const request = { email: EMAIL, emailHash: "h", reason: "r", ip: "unknown" }

  /** 記録の前に見てよいのは「だれの記録か」だけ。そのアドレスから変えた人（#462）はいない */
  const selectDistinct = () => ({ from: () => ({ where: async () => [] }) })

  async function actualReader() {
    return vi.importActual<typeof import("@/modules/identity/infrastructure/authRecordReader")>(
      "@/modules/identity/infrastructure/authRecordReader"
    )
  }

  it("閲覧の記録が終わらないうちは何も読まず、記録に失敗したら読まない", async () => {
    const { viewAuthRecords: actual } = await actualReader()
    let reject!: (error: Error) => void
    const inserted = new Promise((_resolve, r) => (reject = r))
    const select = vi.fn()
    const values = vi.fn(() => inserted)
    const fake = {
      execute: vi.fn().mockResolvedValue([{ id: "u1" }]),
      insert: () => ({ values }),
      selectDistinct,
      select,
    }
    const result = actual(fake as never, request, new Date())
    await vi.waitFor(() => expect(values).toHaveBeenCalled())
    // 記録を待たない実装なら、続けて読むところまで進む
    await flushPromises()
    expect(select).not.toHaveBeenCalled()
    reject(new Error("insert failed"))
    await expect(result).rejects.toThrow("insert failed")
    expect(select).not.toHaveBeenCalled()
  })

  it("記録のあとの読み出しが失敗したら、途中までの結果を返さず例外にする", async () => {
    const { viewAuthRecords: actual } = await actualReader()
    const fake = {
      execute: vi.fn().mockResolvedValue([{ id: "u1" }]),
      insert: () => ({ values: () => Promise.resolve() }),
      selectDistinct,
      select: () => {
        throw new Error("select failed")
      },
    }
    await expect(actual(fake as never, request, new Date())).rejects.toThrow("select failed")
  })
})
