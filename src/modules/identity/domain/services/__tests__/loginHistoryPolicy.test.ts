import { describe, expect, it } from "vitest"
import {
  AUTH_RECORD_VIEW_RETENTION_MS,
  LOGIN_HISTORY_POLICY,
  exceedsLoginHistoryLimit,
  loginHistoryIp,
  loginHistoryUserAgent,
  loginMethodOf,
} from "../loginHistoryPolicy"

const DAY = 24 * 60 * 60 * 1000

describe("ログインの方法の判定", () => {
  it.each([
    ["/sign-in/email-otp", "email-otp"],
    ["/passkey/verify-authentication", "passkey"],
    ["/sign-in/social", "other"],
    ["/sign-in/email-otp/x", "other"],
    ["toString", "other"],
    ["", "other"],
    [undefined, "other"],
  ])("%s は %s", (path, method) => {
    expect(loginMethodOf(path)).toBe(method)
  })
})

describe("履歴に残す IP", () => {
  it("取れた IP はそのまま、空・NULL・undefined なら unknown にする", () => {
    expect(loginHistoryIp("203.0.113.5")).toBe("203.0.113.5")
    for (const ip of ["", null, undefined]) expect(loginHistoryIp(ip)).toBe("unknown")
  })
})

describe("履歴に残す User-Agent", () => {
  it("制御文字（C0・DEL・C1・行区切り）を空白にする", () => {
    expect(loginHistoryUserAgent("a\u0000b\u001b[2Jc\r\nd\u007fe\u009bf\u2028g\u2029h")).toBe("a b [2Jc  d e f g h")
  })

  it("先頭の 512 文字までにする", () => {
    expect(loginHistoryUserAgent("a".repeat(512))).toHaveLength(512)
    expect(loginHistoryUserAgent("a".repeat(513))).toHaveLength(512)
    expect(loginHistoryUserAgent("x\u0007".repeat(1000))).toBe("x ".repeat(256))
  })

  it("取れなければ空文字にする", () => {
    for (const userAgent of ["", null, undefined]) expect(loginHistoryUserAgent(userAgent)).toBe("")
  })

  it("ふつうの User-Agent は変えない", () => {
    const userAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15"
    expect(loginHistoryUserAgent(userAgent)).toBe(userAgent)
  })
})

describe("上限と期間", () => {
  it("直近 24 時間に 50 件あれば、新しい分を残さない", () => {
    expect(LOGIN_HISTORY_POLICY.windowMs).toBe(DAY)
    expect(exceedsLoginHistoryLimit(49)).toBe(false)
    expect(exceedsLoginHistoryLimit(50)).toBe(true)
    expect(exceedsLoginHistoryLimit(51)).toBe(true)
  })

  it("ログイン履歴は 90 日、閲覧の記録は 365 日残す", () => {
    expect(LOGIN_HISTORY_POLICY.retentionMs).toBe(90 * DAY)
    expect(AUTH_RECORD_VIEW_RETENTION_MS).toBe(365 * DAY)
  })
})
