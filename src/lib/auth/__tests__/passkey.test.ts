import { describe, it, expect } from "vitest"
import { SESSION_FRESH_AGE_SECONDS, isSessionFresh, passkeyNameFromUserAgent } from "../passkey"

describe("isSessionFresh（#61 A5 D5）", () => {
  const created = new Date("2026-12-08T00:00:00.000Z")

  it("10 分は 600 秒", () => {
    expect(SESSION_FRESH_AGE_SECONDS).toBe(600)
  })

  it("作った直後は 10 分以内", () => {
    expect(isSessionFresh(created, created)).toBe(true)
  })

  it("599.999 秒は 10 分以内", () => {
    expect(isSessionFresh(created, new Date(created.getTime() + 599_999))).toBe(true)
  })

  it("600 秒ちょうどで古い扱いになる", () => {
    expect(isSessionFresh(created, new Date(created.getTime() + 600_000))).toBe(false)
  })

  it("11 分後は古い", () => {
    expect(isSessionFresh(created, created.getTime() + 11 * 60_000)).toBe(false)
  })

  it("作った時刻が文字列（JSON から）でも判定できる", () => {
    expect(isSessionFresh(created.toISOString(), created.getTime() + 1_000)).toBe(true)
  })

  it.each([null, undefined, "not-a-date"])("作った時刻がない・読めない（%o）なら古い扱い", (value) => {
    expect(isSessionFresh(value, created)).toBe(false)
  })
})

const UA = {
  iPhone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  iPad: "Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1",
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  android:
    "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  windows:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  linux: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
}

describe("passkeyNameFromUserAgent（#61 A5 D5）", () => {
  it("iPhone の Safari なら「iPhone」", () => {
    expect(passkeyNameFromUserAgent(UA.iPhone)).toBe("iPhone")
  })

  it("iPad なら「iPad」", () => {
    expect(passkeyNameFromUserAgent(UA.iPad)).toBe("iPad")
  })

  it("Macintosh の UA でもタッチに対応していれば iPadOS とみて「iPad」", () => {
    expect(passkeyNameFromUserAgent(UA.mac, 5)).toBe("iPad")
  })

  it("Mac なら「Mac」", () => {
    expect(passkeyNameFromUserAgent(UA.mac, 0)).toBe("Mac")
  })

  it("Android なら「Android」", () => {
    expect(passkeyNameFromUserAgent(UA.android)).toBe("Android")
  })

  it("Windows なら「Windows」", () => {
    expect(passkeyNameFromUserAgent(UA.windows)).toBe("Windows")
  })

  it.each([UA.linux, "", "curl/8.0"])("わからなければ「パスキー」（%o）", (ua) => {
    expect(passkeyNameFromUserAgent(ua)).toBe("パスキー")
  })
})
