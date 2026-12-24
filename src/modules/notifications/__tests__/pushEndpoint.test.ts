// @vitest-environment node
import { describe, expect, it } from "vitest"
import { MAX_PUSH_ENDPOINT_LENGTH, parsePushEndpoint } from "../domain/pushEndpoint"

describe("parsePushEndpoint", () => {
  // Scenario: 知られた配信元は受け付ける
  it.each([
    "https://fcm.googleapis.com/fcm/send/abc:DEF_-",
    "https://updates.push.services.mozilla.com/wpush/v2/gAAA",
    "https://web.push.apple.com/QOabc",
    "https://wns2-by3p.notify.windows.com/w/?token=a%2bb",
  ])("知られた配信元 %s は受け付ける", (value) => {
    expect(parsePushEndpoint(value)?.href).toBe(value)
  })

  // Scenario: 知らないホストや社内のアドレスは断る
  it.each([
    "http://fcm.googleapis.com/x",
    "https://169.254.169.254/",
    "https://127.0.0.1/x",
    "https://[::1]/x",
    "https://localhost/x",
    "https://fcm.googleapis.com.example.com/x",
    "https://example.com#.push.apple.com/x",
    "https://example.com/.push.apple.com",
    "https://example.com?.push.apple.com",
    "https://example.com\\.push.apple.com/x",
    "https://fcm.googleapis.com:8443/x",
    "https://a@fcm.googleapis.com/x",
    "https://a:b@fcm.googleapis.com/x",
    "https://fcm.googleapis.com@example.com/x",
    "https://push.apple.com/x",
    "https://.push.apple.com/x",
    "https://evilpush.apple.com/x",
    "https://fcm.googleapis.com./x",
    "https://web.push.apple.com./x",
    "https://fcm.googleapis.com/x#y",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "fcm.googleapis.com/x",
    "",
  ])("%s は断る", (value) => {
    expect(parsePushEndpoint(value)).toBeNull()
  })

  it("書き方が違っても、解いた後の同じ URL にそろえる", () => {
    expect(parsePushEndpoint("HTTPS://FCM.googleapis.com:443/a/../x")?.href).toBe("https://fcm.googleapis.com/x")
  })

  it("上限の長さまで受け付け、1 文字でも超えたら断る", () => {
    const base = "https://fcm.googleapis.com/"
    const longest = base + "a".repeat(MAX_PUSH_ENDPOINT_LENGTH - base.length)
    expect(parsePushEndpoint(longest)?.href).toBe(longest)
    expect(parsePushEndpoint(`${longest}a`)).toBeNull()
    // 解くと文字が % の形に伸びて、上限を超えるもの
    expect(parsePushEndpoint(base + "あ".repeat(1000))).toBeNull()
  })
})
