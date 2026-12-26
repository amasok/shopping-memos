// @vitest-environment node
import { createPublicKey, verify } from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createPushDevice, createVapidEnv } from "@/test/pushDevice"
import {
  currentVapidKeys,
  encryptPushBody,
  encryptPushCategory,
  isValidPushKeys,
  vapidAuthorization,
} from "../infrastructure/webPush"

/** RFC 8291 の 5 節と付録 A の例 */
const RFC_8291 = {
  plaintext: "V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24",
  senderPrivateKey: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  body:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml" +
    "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT" +
    "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
}
const bytes = (value: string) => Buffer.from(value, "base64url")

describe("プッシュの本文の暗号化", () => {
  // Scenario: 暗号化が仕様の例と一致する
  it("RFC 8291 の 5 節の例と同じ結果になる", () => {
    const { p256dh, auth, salt, senderPrivateKey } = RFC_8291
    const options = { salt: bytes(salt), senderPrivateKey: bytes(senderPrivateKey) }
    expect(encryptPushBody(bytes(RFC_8291.plaintext), { p256dh, auth }, options).toString("base64url")).toBe(RFC_8291.body)
  })

  // Scenario: 送る中身に名前が入らない
  it("中身は版と区分だけで、どの区分でも同じ長さになる", () => {
    const device = createPushDevice()
    const categories = ["join_request", "rekey_request", "invite", "group", "safety", "agent"] as const
    const bodies = categories.map((category) => encryptPushCategory(category, device))
    expect(bodies.map((body) => JSON.parse(device.read(body)))).toEqual(categories.map((c) => ({ v: 1, c })))
    expect(new Set(bodies.map((body) => body.length)).size).toBe(1)
    expect(device.decrypt(bodies[0])).toHaveLength(128)
  })

  it("同じ中身でも、毎回違う鍵と塩で暗号化する", () => {
    const device = createPushDevice()
    const [a, b] = [encryptPushCategory("group", device), encryptPushCategory("group", device)]
    expect(a.subarray(0, 16)).not.toEqual(b.subarray(0, 16))
    expect(a.subarray(21, 86)).not.toEqual(b.subarray(21, 86))
  })

  it("形の違う鍵・曲線の上にない鍵・長すぎる本文は、値を含まない例外にする", () => {
    const { p256dh, auth } = createPushDevice()
    const offCurve = Buffer.concat([Buffer.of(4), Buffer.alloc(64, 1)]).toString("base64url")
    for (const keys of [{ p256dh: offCurve, auth }, { p256dh: p256dh.slice(4), auth }, { p256dh, auth: "AAAA" }]) {
      expect(() => encryptPushCategory("group", keys)).toThrow(
        expect.objectContaining({ message: expect.not.stringContaining(keys.p256dh) })
      )
    }
    expect(() => encryptPushBody(Buffer.alloc(4096), { p256dh, auth })).toThrow("長すぎます")
  })

  it("端末の鍵は、長さと先頭のバイトを確かめる", () => {
    const { p256dh, auth } = createPushDevice()
    const compressed = Buffer.concat([Buffer.of(2), Buffer.alloc(64, 1)]).toString("base64url")
    expect(isValidPushKeys({ p256dh, auth })).toBe(true)
    expect(isValidPushKeys({ p256dh: compressed, auth })).toBe(false)
    expect(isValidPushKeys({ p256dh: `${p256dh}AA`, auth })).toBe(false)
    expect(isValidPushKeys({ p256dh, auth: `${auth}AA` })).toBe(false)
  })
})

describe("VAPID", () => {
  afterEach(() => vi.restoreAllMocks())

  it("送り先のオリジンと 12 時間の期限を、公開鍵で確かめられる ES256 の署名で示す", () => {
    const env = createVapidEnv()
    const now = new Date("2026-12-24T00:00:00Z")
    const header = vapidAuthorization("https://fcm.googleapis.com", currentVapidKeys(env)!, now)
    const [, head, claims, signature, key] = header.match(/^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/)!
    expect(key).toBe(env.VAPID_PUBLIC_KEY)
    expect(JSON.parse(bytes(head).toString())).toEqual({ typ: "JWT", alg: "ES256" })
    expect(JSON.parse(bytes(claims).toString())).toEqual({
      aud: "https://fcm.googleapis.com",
      exp: now.getTime() / 1000 + 12 * 60 * 60,
      sub: expect.stringMatching(/^https:\/\//),
    })
    const point = bytes(key)
    const [x, y] = [point.subarray(1, 33), point.subarray(33)].map((part) => part.toString("base64url"))
    const publicKey = createPublicKey({ key: { kty: "EC", crv: "P-256", x, y }, format: "jwk" })
    const isValid = verify(
      "sha256",
      Buffer.from(`${head}.${claims}`),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      bytes(signature)
    )
    expect(isValid).toBe(true)
  })

  it("鍵がなければ、何もログに出さずに使わない", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    expect(currentVapidKeys({})).toBeNull()
    expect(currentVapidKeys({ VAPID_PUBLIC_KEY: "", VAPID_PRIVATE_KEY: " " })).toBeNull()
    expect(error).not.toHaveBeenCalled()
  })

  // Scenario: 対になっていない鍵では送らない
  it("組が合わない・片方だけ・形が違う鍵は使わず、値を含まないエラーを 1 回だけ出す", () => {
    const [a, b] = [createVapidEnv(), createVapidEnv()]
    const zero = Buffer.alloc(32).toString("base64url")
    const broken = [
      { ...a, VAPID_PRIVATE_KEY: b.VAPID_PRIVATE_KEY },
      { VAPID_PUBLIC_KEY: a.VAPID_PUBLIC_KEY },
      { VAPID_PRIVATE_KEY: a.VAPID_PRIVATE_KEY },
      { ...a, VAPID_PRIVATE_KEY: zero },
      { ...a, VAPID_PUBLIC_KEY: a.VAPID_PUBLIC_KEY.slice(1) },
    ]
    for (const env of broken) {
      const error = vi.spyOn(console, "error").mockImplementation(() => {})
      expect(currentVapidKeys(env)).toBeNull()
      expect(currentVapidKeys(env)).toBeNull()
      expect(error).toHaveBeenCalledTimes(1)
      const logged = String(error.mock.calls[0])
      for (const value of Object.values(env)) expect(logged).not.toContain(value)
      error.mockRestore()
    }
  })
})
