import { describe, expect, it } from "vitest"
import { TEXT_LIMITS } from "../limits"
import {
  TEXT_BYTE_LIMITS,
  authKeySchema,
  e2eeSetupInputSchema,
  encryptedTextSchema,
  isPersonalEnvelope,
  keyWrapSchema,
  parseE1Envelope,
  parsePersonalEnvelope,
} from "../e2ee"

/** 本体が bytes バイトの base64url */
const body = (bytes: number) => Buffer.alloc(bytes, 1).toString("base64url")

const KEY_ID = "Ab3_-xYz01234567"

describe("e1 の値の形（#299）", () => {
  it("版と本体のバイト数を読む", () => {
    expect(parseE1Envelope(`e1.p1.${body(28)}`)).toEqual({ scope: "personal", version: 1, bodyBytes: 28 })
    expect(parseE1Envelope(`e1.p12.${body(29)}`)).toEqual({ scope: "personal", version: 12, bodyBytes: 29 })
    expect(parseE1Envelope(`e1.p2147483647.${body(30)}`)).toEqual({
      scope: "personal",
      version: 2147483647,
      bodyBytes: 30,
    })
  })

  it("グループの鍵の値は、鍵の ID を読み、個人の鍵の値とは見分ける（#300）", () => {
    const value = `e1.g${KEY_ID}.${body(28)}`
    expect(parseE1Envelope(value)).toEqual({ scope: "group", keyId: KEY_ID, bodyBytes: 28 })
    expect(parsePersonalEnvelope(value)).toBeNull()
    expect(isPersonalEnvelope(value)).toBe(false)
    expect(isPersonalEnvelope(`e1.p1.${body(28)}`)).toBe(true)
    // 数字だけの ID も、版とは読まない
    expect(parseE1Envelope(`e1.g${"1".repeat(16)}.${body(28)}`)).toMatchObject({ scope: "group", keyId: "1".repeat(16) })
  })

  it.each([
    "牛乳",
    "e1.",
    `e1.p0.${body(28)}`,
    `e1.p01.${body(28)}`,
    `e1.p-1.${body(28)}`,
    `e1.p1.${body(27)}`,
    `e1.p1.${body(28)}=`,
    `e1.p1.${body(28)}\n`,
    `e1.p1.${body(28)}.x`,
    `e1.g1.${body(28)}`,
    `E1.p1.${body(28)}`,
    ` e1.p1.${body(28)}`,
    `e1.p2147483648.${body(28)}`,
    `e1.p${"9".repeat(400)}.${body(28)}`,
    `e1.p1.${"A".repeat(41)}`,
    `e1.g${KEY_ID.slice(1)}.${body(28)}`,
    `e1.g${KEY_ID}A.${body(28)}`,
    `e1.g${KEY_ID.slice(1)}+.${body(28)}`,
    `e1.g${KEY_ID}.${body(27)}`,
    `e1.g${KEY_ID}.${body(28)}=`,
    `e1.p${KEY_ID}.${body(28)}`,
    `e1.${KEY_ID}.${body(28)}`,
  ])("形の違う値は e1 と見ない（%#）", (value) => {
    expect(parseE1Envelope(value)).toBeNull()
    expect(isPersonalEnvelope(value)).toBe(false)
  })
})

describe("暗号化する列の大きさ（#299）", () => {
  const name = encryptedTextSchema(TEXT_BYTE_LIMITS.itemName)
  const ok = (value: string) => name.safeParse(value).success

  it("バイト数の上限は、今の文字数の上限の 3 倍", () => {
    for (const [key, max] of Object.entries(TEXT_BYTE_LIMITS)) {
      expect(max).toBe(TEXT_LIMITS[key as keyof typeof TEXT_BYTE_LIMITS] * 3)
    }
  })

  it("上限の文字数の値は、日本語でも絵文字でも通る", () => {
    expect(ok("あ".repeat(100))).toBe(true)
    expect(ok("😀".repeat(50))).toBe(true)
  })

  it("平文は 300 バイトまで通り、301 バイトは断る", () => {
    expect(ok("a".repeat(300))).toBe(true)
    expect(ok("a".repeat(301))).toBe(false)
    expect(ok("あ".repeat(100) + "a")).toBe(false)
  })

  it("e1 の値は本体が 300 + 28 バイトまで通り、超えると断る", () => {
    expect(ok(`e1.p1.${body(328)}`)).toBe(true)
    expect(ok(`e1.p1.${body(329)}`)).toBe(false)
  })

  it("e1. で始まり形の合わない値は断る", () => {
    expect(ok("e1.牛乳")).toBe(false)
    expect(ok(`e1.p${"1".repeat(200)}.${body(28)}`)).toBe(false)
  })

  it("グループの鍵の値は、受け付けの規則ができるまで断る（#300）", () => {
    expect(ok(`e1.g${KEY_ID}.${body(28)}`)).toBe(false)
  })

  it("エラーに値が入らない", () => {
    const result = name.safeParse("秘密".repeat(200))
    expect(JSON.stringify(result.error?.issues)).not.toContain("秘密")
  })
})

describe("鍵の包みと authKey の入力（#299）", () => {
  const wrap = `w1.${body(60)}`
  const key = body(32)
  const setup = { generation: 1, authKeyHash: key, recoveryWrap: wrap, accountWrap: wrap }

  it("w1 の形で 512 文字までの包みだけを受け付ける", () => {
    expect(keyWrapSchema.safeParse(wrap).success).toBe(true)
    expect(keyWrapSchema.safeParse(`w1.${"A".repeat(509)}`).success).toBe(false) // 509 は base64url であり得ない長さ
    expect(keyWrapSchema.safeParse(`w1.${"A".repeat(508)}`).success).toBe(true)
    expect(keyWrapSchema.safeParse(`w1.${"A".repeat(510)}`).success).toBe(false)
    for (const bad of ["", "w1.", `w1.${body(28)}`, `e1.p1.${body(60)}`, body(60), `${wrap}\n`]) {
      expect(keyWrapSchema.safeParse(bad).success, bad).toBe(false)
    }
  })

  it("authKey は 32 バイトの base64url だけを受け付け、エラーに値が入らない", () => {
    expect(authKeySchema.safeParse(key).success).toBe(true)
    for (const bad of [body(31), body(33), `${key}=`, `${key.slice(0, -1)}B`]) {
      const result = authKeySchema.safeParse(bad)
      expect(result.success, bad).toBe(false)
      expect(JSON.stringify(result.error)).not.toContain(bad)
    }
  })

  it("復旧キーの包みか account の包みのない準備・余計な値のある準備は断る", () => {
    expect(e2eeSetupInputSchema.parse(setup).passkeyWraps).toEqual([])
    expect(e2eeSetupInputSchema.safeParse({ ...setup, recoveryWrap: undefined }).success).toBe(false)
    expect(e2eeSetupInputSchema.safeParse({ ...setup, accountWrap: undefined }).success).toBe(false)
    expect(e2eeSetupInputSchema.safeParse({ ...setup, accountKey: key }).success).toBe(false)
  })

  it("同じパスキーの包みが 2 つある準備は断る", () => {
    const passkey = { credentialId: "cred", wrapped: wrap }
    expect(e2eeSetupInputSchema.safeParse({ ...setup, passkeyWraps: [passkey] }).success).toBe(true)
    expect(e2eeSetupInputSchema.safeParse({ ...setup, passkeyWraps: [passkey, passkey] }).success).toBe(false)
  })
})

describe("base64url の余りのビット", () => {
  // 30 バイトは余りなし、29 バイトは 2 文字余り… の 3 通り
  it.each([29, 30, 31])("%i バイトの本体は通り、余りのビットが 0 でない値は断る", (length) => {
    const body = Buffer.alloc(length, 0).toString("base64url")
    expect(parseE1Envelope(`e1.p1.${body}`)).toEqual({ scope: "personal", version: 1, bodyBytes: length })
    expect(keyWrapSchema.safeParse(`w1.${body}`).success).toBe(true)
    const broken = `${body.slice(0, -1)}B`
    expect(parseE1Envelope(`e1.p1.${broken}`) === null).toBe(length !== 30)
    expect(keyWrapSchema.safeParse(`w1.${broken}`).success).toBe(length === 30)
  })
})
