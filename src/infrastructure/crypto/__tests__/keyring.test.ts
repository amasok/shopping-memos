import { describe, expect, it } from "vitest"
import { randomBytes } from "node:crypto"
import { currentFieldKeyring, FieldEncryptionConfigError, resolveFieldKeyring } from "../keyring"

const key = () => randomBytes(32).toString("base64")
const TEST_KEY = Buffer.from("test-only-field-key-v1-000000000").toString("base64")
const CI_KEY = Buffer.from("e2e-ci-only-field-key-v1-0000000").toString("base64")

function expectConfigError(fn: () => unknown, ...mustNotContain: string[]) {
  let caught: unknown
  try {
    fn()
  } catch (e) {
    caught = e
  }
  expect(caught).toBeInstanceOf(FieldEncryptionConfigError)
  for (const secret of mustNotContain) {
    expect((caught as Error).message).not.toContain(secret)
  }
}

describe("resolveFieldKeyring", () => {
  it("版ごとの鍵と有効な版を読む", () => {
    const k1 = key()
    const k2 = key()
    const ring = resolveFieldKeyring({ FIELD_ENCRYPTION_KEYS: `1:${k1}, 2:${k2}`, FIELD_ENCRYPTION_ACTIVE_KEY: "2" })
    expect(ring.activeVersion).toBe(2)
    expect(ring.keys.get(1)?.toString("base64")).toBe(k1)
    expect(ring.keys.get(2)?.toString("base64")).toBe(k2)
    expect(ring.writeEnabled).toBe(false)
  })

  it("FIELD_ENCRYPTION_WRITE は on のときだけ有効で、on・off・空以外は断る", () => {
    const base = { FIELD_ENCRYPTION_KEYS: `1:${key()}`, FIELD_ENCRYPTION_ACTIVE_KEY: "1" }
    expect(resolveFieldKeyring({ ...base, FIELD_ENCRYPTION_WRITE: "on" }).writeEnabled).toBe(true)
    expect(resolveFieldKeyring({ ...base, FIELD_ENCRYPTION_WRITE: "off" }).writeEnabled).toBe(false)
    expect(resolveFieldKeyring({ ...base, FIELD_ENCRYPTION_WRITE: "" }).writeEnabled).toBe(false)
    expectConfigError(() => resolveFieldKeyring({ ...base, FIELD_ENCRYPTION_WRITE: "true" }))
  })

  it("有効な版の鍵が一覧にないと断り、文言に鍵の値を入れない", () => {
    const k1 = key()
    expectConfigError(
      () => resolveFieldKeyring({ FIELD_ENCRYPTION_KEYS: `1:${k1}`, FIELD_ENCRYPTION_ACTIVE_KEY: "2" }),
      k1
    )
  })

  it("32 バイトでない鍵を断る", () => {
    const short = randomBytes(16).toString("base64")
    expectConfigError(
      () => resolveFieldKeyring({ FIELD_ENCRYPTION_KEYS: `1:${short}`, FIELD_ENCRYPTION_ACTIVE_KEY: "1" }),
      short
    )
  })

  it("同じ版が 2 回あると断る", () => {
    const k1 = key()
    const k2 = key()
    expectConfigError(
      () => resolveFieldKeyring({ FIELD_ENCRYPTION_KEYS: `1:${k1},1:${k2}`, FIELD_ENCRYPTION_ACTIVE_KEY: "1" }),
      k1,
      k2
    )
  })

  it.each([
    ["版のない鍵", `${key()}`],
    ["版が 0", `0:${key()}`],
    ["版が数字でない", `a:${key()}`],
    ["base64 でない鍵", `1:${"!".repeat(44)}`],
    ["空の項目", `1:${key()},`],
  ])("形の誤った鍵を断る（%s）", (_label, keys) => {
    expectConfigError(() => resolveFieldKeyring({ FIELD_ENCRYPTION_KEYS: keys, FIELD_ENCRYPTION_ACTIVE_KEY: "1" }))
  })

  it("有効な版が数字でなければ断る", () => {
    expectConfigError(() => resolveFieldKeyring({ FIELD_ENCRYPTION_KEYS: `1:${key()}`, FIELD_ENCRYPTION_ACTIVE_KEY: "x" }))
  })

  it("ローカルの開発で鍵が空なら開発用の鍵を使う", () => {
    const ring = resolveFieldKeyring({})
    expect(ring.activeVersion).toBe(1)
    expect(ring.keys.get(1)?.length).toBe(32)
  })

  it("片方だけ空なら開発でも断る", () => {
    expectConfigError(() => resolveFieldKeyring({ FIELD_ENCRYPTION_KEYS: `1:${key()}` }))
    expectConfigError(() => resolveFieldKeyring({ FIELD_ENCRYPTION_ACTIVE_KEY: "1" }))
  })

  it.each([{ VERCEL_ENV: "production" }, { VERCEL_ENV: "preview" }, { NODE_ENV: "production" }])(
    "本番・Vercel では鍵が必須（%o）",
    (env) => {
      expectConfigError(() => resolveFieldKeyring(env))
    }
  )

  it.each(["production", "preview"])("VERCEL_ENV=%s ではテスト用・CI 用・開発用の鍵を断る", (vercelEnv) => {
    for (const dummy of [TEST_KEY, CI_KEY]) {
      expectConfigError(
        () =>
          resolveFieldKeyring({
            VERCEL_ENV: vercelEnv,
            FIELD_ENCRYPTION_KEYS: `1:${key()},2:${dummy}`,
            FIELD_ENCRYPTION_ACTIVE_KEY: "1",
          }),
        dummy
      )
    }
    expect(() =>
      resolveFieldKeyring({ VERCEL_ENV: vercelEnv, FIELD_ENCRYPTION_KEYS: `1:${key()}`, FIELD_ENCRYPTION_ACTIVE_KEY: "1" })
    ).not.toThrow()
  })

  it("NODE_ENV=production だけ（E2E の next start）ならテスト用の鍵を使える", () => {
    expect(() =>
      resolveFieldKeyring({ NODE_ENV: "production", FIELD_ENCRYPTION_KEYS: `1:${CI_KEY}`, FIELD_ENCRYPTION_ACTIVE_KEY: "1" })
    ).not.toThrow()
  })
})

describe("currentFieldKeyring", () => {
  it("環境変数が変わったら読み直す", () => {
    const env: Record<string, string> = { FIELD_ENCRYPTION_KEYS: `1:${key()}`, FIELD_ENCRYPTION_ACTIVE_KEY: "1" }
    expect(currentFieldKeyring(env).activeVersion).toBe(1)
    env.FIELD_ENCRYPTION_KEYS += `,2:${key()}`
    env.FIELD_ENCRYPTION_ACTIVE_KEY = "2"
    expect(currentFieldKeyring(env).activeVersion).toBe(2)
    env.FIELD_ENCRYPTION_ACTIVE_KEY = "3"
    expectConfigError(() => currentFieldKeyring(env))
  })
})
