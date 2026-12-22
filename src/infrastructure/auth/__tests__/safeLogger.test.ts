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

  it("ふつうの文言はそのまま、レベルに合う出力先に出す", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    writeAuthLog("warn", "Rate limiting could not determine a client IP")
    writeAuthLog("error", "Invalid origin: https://evil.example")
    expect(warn).toHaveBeenCalledWith("[auth] Rate limiting could not determine a client IP")
    expect(error).toHaveBeenCalledWith("[auth] Invalid origin: https://evil.example")
  })
})
