// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest"
import { writeAuthLog } from "../safeLogger"

const EMAIL = "hanako@example.com"
const IP = "203.0.113.7"

function dbError() {
  const cause = Object.assign(new Error("connection terminated"), { name: "PostgresError", code: "57P01" })
  return Object.assign(
    new Error(`Failed query: select * from "auth_verifications" where "identifier" = $1\nparams: sign-in-otp-${EMAIL},${IP}`, {
      cause,
    }),
    { query: "select 1", params: [EMAIL, IP] }
  )
}

function capture(run: () => void): string {
  const lines: unknown[][] = []
  const spies = (["error", "warn", "info", "log"] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation((...args) => void lines.push(args))
  )
  run()
  spies.forEach((s) => s.mockRestore())
  // 出力がすべて文字列なら、オブジェクトの中の値が後から展開されることはない
  expect(lines.flat().every((v) => typeof v === "string")).toBe(true)
  return lines.map((l) => l.join(" ")).join("\n")
}

describe("Better Auth のログ（#313）", () => {
  afterEach(() => vi.restoreAllMocks())

  it("DB のエラーは種類と SQLSTATE だけを出し、メールアドレスと IP を出さない", () => {
    const out = capture(() => writeAuthLog("error", "Error", dbError()))
    expect(out).toContain("57P01")
    expect(out).not.toContain(EMAIL)
    expect(out).not.toContain(IP)
  })

  it("エラーが最初の引数でも、値を出さない（ライブラリは logger.error(e) とも呼ぶ）", () => {
    const out = capture(() => writeAuthLog("error", dbError()))
    expect(out).toContain("57P01")
    expect(out).not.toContain(EMAIL)
  })

  it("DB のエラーのメッセージだけが文字列で渡されても、SQL と値を出さない", () => {
    const out = capture(() => writeAuthLog("error", dbError().message))
    expect(out).toContain("[auth]")
    expect(out).not.toContain(EMAIL)
    expect(out).not.toContain(IP)
    expect(out).not.toContain("select")
  })

  it("文言の中のメールアドレスは伏せる", () => {
    const out = capture(() => {
      writeAuthLog("warn", `Sign-up attempt for existing email: ${EMAIL}`)
      writeAuthLog("error", "failed", new Error(`no user ${EMAIL}`))
    })
    expect(out).toContain("Sign-up attempt for existing email")
    expect(out).not.toContain(EMAIL)
  })

  it("オブジェクトは項目の名前だけを出す", () => {
    const out = capture(() => writeAuthLog("error", "Failed", { email: EMAIL, provider: "x" }))
    expect(out).toContain("email")
    expect(out).not.toContain(EMAIL)
  })

  it("DB のエラーを文字列に写して包んだエラーでも、SQL と値を出さない", () => {
    const out = capture(() => writeAuthLog("error", "failed", new Error(`wrapped: ${dbError().message}`)))
    expect(out).not.toContain(EMAIL)
    expect(out).not.toContain(IP)
    expect(out).not.toContain("select")
  })

  it.each([
    ["文字列", (v: string) => v],
    ["エラー", (v: string) => new Error(v)],
    ["項目の名前", (v: string) => ({ [v]: 1 })],
  ])("とても長い値（%s）でも短い時間で終わり、切り詰めて出す", (_label, wrap) => {
    for (const long of ["a".repeat(1_000_000), "a@".repeat(500_000)]) {
      const start = performance.now()
      const out = capture(() => writeAuthLog("error", "Invalid callbackURL:", wrap(long)))
      // 直す前は 5 万文字で約 4 秒。遅い CI でも余裕のある値にする
      expect(performance.now() - start).toBeLessThan(500)
      // 短いアドレスの並びは伏せ字で少し伸びる（3 文字 → 7 文字）ので、上限の 3 倍までとする
      expect(out.length).toBeLessThan(3000)
    }
  })

  it("改行と制御文字を空白にして、ログの行を偽れないようにする", () => {
    const out = capture(() => writeAuthLog("error", "Invalid origin: x\r\n[auth] 偽の行\u001b[31m\u2028次"))
    expect(out).toBe("[auth] Invalid origin: x [auth] 偽の行 [31m 次")
  })

  it("ふつうの文言はそのまま、レベルに合う出力先に出す", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    writeAuthLog("warn", "Rate limiting could not determine a client IP")
    writeAuthLog("error", "Invalid origin: https://evil.example")
    expect(warn).toHaveBeenCalledWith("[auth] Rate limiting could not determine a client IP")
    expect(error).toHaveBeenCalledWith("[auth] Invalid origin: https://evil.example")
  })
})
