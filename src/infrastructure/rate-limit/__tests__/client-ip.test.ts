import { describe, expect, it } from "vitest"
import { getClientIp, toRateLimitKey } from "../client-ip"

describe("getClientIp", () => {
  it("x-real-ip を優先する", () => {
    const headers = new Headers({ "x-real-ip": "1.2.3.4", "x-vercel-forwarded-for": "5.6.7.8" })

    expect(getClientIp(headers)).toBe("1.2.3.4")
  })

  it("x-forwarded-for を偽っても数え先は変わらない", () => {
    const a = new Headers({ "x-real-ip": "198.51.100.7", "x-forwarded-for": "10.0.0.1" })
    const b = new Headers({ "x-real-ip": "198.51.100.7", "x-forwarded-for": "10.0.0.2" })

    expect(getClientIp(a)).toBe(getClientIp(b))
    expect(getClientIp(a)).toBe("198.51.100.7")
  })

  it("x-real-ip が無ければ x-vercel-forwarded-for の先頭を使う", () => {
    const headers = new Headers({ "x-vercel-forwarded-for": "203.0.113.5, 10.0.0.1" })

    expect(getClientIp(headers)).toBe("203.0.113.5")
  })

  it("x-forwarded-for だけでは使わず unknown にする", () => {
    const headers = new Headers({ "x-forwarded-for": "5.6.7.8" })

    expect(getClientIp(headers)).toBe("unknown")
  })

  it("どれも無ければ unknown", () => {
    expect(getClientIp(new Headers())).toBe("unknown")
  })
})

describe("toRateLimitKey", () => {
  it("IPv4 はそのまま使う", () => {
    expect(toRateLimitKey("203.0.113.5")).toBe("203.0.113.5")
  })

  it("同じ /64 の IPv6 アドレスは同じキーにする", () => {
    const a = toRateLimitKey("2001:db8:1:2::1")
    const b = toRateLimitKey("2001:db8:1:2:ffff::9")

    expect(a).toBe(b)
    expect(toRateLimitKey("2001:db8:1:3::1")).not.toBe(a)
  })

  it("表記の違い（大文字・先頭の 0・:: の位置）をそろえる", () => {
    expect(toRateLimitKey("2001:0DB8:0001:0002:0:0:0:1")).toBe(toRateLimitKey("2001:db8:1:2::1"))
    expect(toRateLimitKey("2001:db8::1")).toBe(toRateLimitKey("2001:db8:0:0:1::"))
  })

  it("IPv4 射影アドレスは IPv4 として扱う", () => {
    expect(toRateLimitKey("::ffff:203.0.113.5")).toBe("203.0.113.5")
    expect(toRateLimitKey("::ffff:cb00:7105")).toBe("203.0.113.5")
  })

  it("IPv4 埋め込みの末尾があっても /64 にそろえる", () => {
    expect(toRateLimitKey("2001:db8:1:2::203.0.113.5")).toBe(toRateLimitKey("2001:db8:1:2::1"))
  })

  it("ゾーン ID は捨てる", () => {
    expect(toRateLimitKey("fe80::1%eth0")).toBe(toRateLimitKey("fe80::2"))
  })

  it("形が崩れた値はそのまま（小文字で）キーにする", () => {
    expect(toRateLimitKey("unknown")).toBe("unknown")
    expect(toRateLimitKey("1:2:3")).toBe("1:2:3")
    expect(toRateLimitKey("1::2::3")).toBe("1::2::3")
    expect(toRateLimitKey("1:2:3:4:5:6:7:8:9")).toBe("1:2:3:4:5:6:7:8:9")
    expect(toRateLimitKey("g::1")).toBe("g::1")
  })
})
