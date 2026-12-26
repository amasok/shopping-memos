// @vitest-environment node
import { describe, it, expect } from "vitest"
import { CLIENT_IP_HEADERS, IPV6_SUBNET, UNKNOWN_IP, clientIpForTurnstile, clientIpKey } from "../clientIp"

function headers(init: Record<string, string>) {
  return new Headers(init)
}

describe("IP のキー（#61 A3a 1.2。design の D4）", () => {
  it("x-real-ip だけを使う", () => {
    expect(CLIENT_IP_HEADERS).toEqual(["x-real-ip"])
    expect(clientIpKey(headers({ "x-real-ip": "203.0.113.1" }))).toBe("203.0.113.1")
  })

  it("x-forwarded-for を変えても、キーは x-real-ip のまま（x-forwarded-for を変えても上限は変わらない）", () => {
    for (const forged of ["1.1.1.1", "8.8.8.8, 203.0.113.1", "10.0.0.1"]) {
      expect(clientIpKey(headers({ "x-real-ip": "203.0.113.1", "x-forwarded-for": forged }))).toBe("203.0.113.1")
    }
  })

  it("x-real-ip がなければ、x-forwarded-for・x-vercel-forwarded-for があっても 'unknown'", () => {
    expect(
      clientIpKey(headers({ "x-forwarded-for": "1.1.1.1", "x-vercel-forwarded-for": "2.2.2.2" }))
    ).toBe(UNKNOWN_IP)
  })

  it("同じ /64 の IPv6 は 1 つのキーにまとめる（同じ /64 の IPv6 は 1 つの IP として数える）", () => {
    expect(IPV6_SUBNET).toBe(64)
    const a = clientIpKey(headers({ "x-real-ip": "2001:db8:1:2::1" }))
    const b = clientIpKey(headers({ "x-real-ip": "2001:db8:1:2:ffff:ffff:ffff:ffff" }))
    const other = clientIpKey(headers({ "x-real-ip": "2001:db8:1:3::1" }))
    expect(a).toBe(b)
    expect(a).not.toBe(other)
  })

  it("大文字・省略の違う同じ IPv6 は同じキーになる", () => {
    expect(clientIpKey(headers({ "x-real-ip": "2001:DB8:0:0::1" }))).toBe(
      clientIpKey(headers({ "x-real-ip": "2001:db8::1" }))
    )
  })

  it("IPv4 を埋め込んだ IPv6 は IPv4 にする", () => {
    for (const value of ["::ffff:203.0.113.1", "::FFFF:203.0.113.1", "::ffff:cb00:7101", "0:0:0:0:0:ffff:cb00:7101"]) {
      expect(clientIpKey(headers({ "x-real-ip": value }))).toBe("203.0.113.1")
    }
  })

  it("/64 の境目: 4 グループ目が違えば別のキー、5 グループ目からの違い（IPv4 の埋め込みも）は同じキー", () => {
    const key = (value: string) => clientIpKey(headers({ "x-real-ip": value }))
    expect(key("2001:db8:1:2::")).toBe(key("2001:db8:1:2:aaaa:bbbb:cccc:dddd"))
    expect(key("2001:db8:1:2::203.0.113.5")).toBe(key("2001:db8:1:2::1"))
    expect(key("2001:db8:1:2::")).not.toBe(key("2001:db8:1:3::"))
  })

  it("とても長い値でも例外を投げず 'unknown' にする", () => {
    for (const value of ["1:".repeat(50_000) + "1", "a".repeat(100_000), ",".repeat(100_000)]) {
      expect(clientIpKey(headers({ "x-real-ip": value }))).toBe(UNKNOWN_IP)
    }
  })

  it("Turnstile には丸める前の x-real-ip を渡し、IP でなければ 'unknown'", () => {
    expect(clientIpForTurnstile(headers({ "x-real-ip": "2001:db8:1:2::1" }))).toBe("2001:db8:1:2::1")
    expect(clientIpForTurnstile(headers({ "x-real-ip": "203.0.113.1", "x-forwarded-for": "1.1.1.1" }))).toBe("203.0.113.1")
    expect(clientIpForTurnstile(headers({ "x-real-ip": "1.1.1.1, 2.2.2.2" }))).toBe(UNKNOWN_IP)
    expect(clientIpForTurnstile(headers({}))).toBe(UNKNOWN_IP)
  })

  it.each(["", "   ", "not-an-ip", "203.0.113.1, 198.51.100.1", "999.1.1.1", "::ffff:999.1.1.1", "1::2::3", "1:2:3:4:5:6:7:8:9", "12345::1", "g::1", "::1.2.3"])(
    "IP として読めない x-real-ip（%s）は 'unknown'（制限は外さない）",
    (value) => {
      expect(clientIpKey(headers({ "x-real-ip": value }))).toBe(UNKNOWN_IP)
    }
  )
})
