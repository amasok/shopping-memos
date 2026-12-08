// @vitest-environment node
import { describe, it, expect } from "vitest"
import { PASSKEY_POLICY, decidePasskeyRegistration, exceedsPasskeyLimit, hasReachedPasskeyLimit } from "../passkeyPolicy"

describe("パスキーの件数と登録の回数の上限（#61 A5 D4）", () => {
  it("上限の値は 1 人 10 件・1 人 24 時間に 5 回・IP ごとに 24 時間に 10 回", () => {
    expect(PASSKEY_POLICY).toMatchObject({
      maxPasskeysPerUser: 10,
      registrationsPerUserPerWindow: 5,
      registrationsPerIpPerWindow: 10,
      windowMs: 24 * 60 * 60 * 1000,
    })
  })

  it("9 件までは追加でき、10 件で上限", () => {
    expect(hasReachedPasskeyLimit(9)).toBe(false)
    expect(hasReachedPasskeyLimit(10)).toBe(true)
    expect(hasReachedPasskeyLimit(11)).toBe(true)
  })

  it("登録した後の件数は 10 件までなら超えていない、11 件で超えた（#250）", () => {
    expect(exceedsPasskeyLimit(10)).toBe(false)
    expect(exceedsPasskeyLimit(11)).toBe(true)
  })

  it("ユーザーの 4 回目までと IP の 9 回目までなら受け付ける", () => {
    expect(decidePasskeyRegistration({ userCount: 4, ipCount: 9 })).toEqual({ kind: "allow" })
  })

  it("ユーザーの 5 回の後（6 回目）は断る", () => {
    expect(decidePasskeyRegistration({ userCount: 5, ipCount: 0 })).toEqual({ kind: "reject", reason: "user-limit" })
  })

  it("IP の 10 回の後（11 回目）は断る", () => {
    expect(decidePasskeyRegistration({ userCount: 0, ipCount: 10 })).toEqual({ kind: "reject", reason: "ip-limit" })
  })
})
