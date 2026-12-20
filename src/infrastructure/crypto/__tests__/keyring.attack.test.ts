import { afterEach, describe, expect, it } from "vitest"
import { randomBytes } from "node:crypto"
import {
  currentFieldKeyring,
  DEV_FIELD_ENCRYPTION_KEYS,
  FieldEncryptionConfigError,
  resolveFieldKeyring,
} from "../keyring"

/** 壊しにいく側のテスト（#297 段階 1）。鍵の誤設定・形の細工・環境の取り違え・文言に鍵が出ないこと */

const key = () => randomBytes(32).toString("base64")

function configError(env: Record<string, string | undefined>): Error {
  try {
    resolveFieldKeyring(env)
  } catch (e) {
    expect(e).toBeInstanceOf(FieldEncryptionConfigError)
    return e as Error
  }
  throw new Error("設定の誤りを断らなかった")
}

describe("鍵の形の細工", () => {
  it.each([
    ["末尾のカンマ", (k: string) => `1:${k},`],
    ["先頭のカンマ", (k: string) => `,1:${k}`],
    ["版の区切りのコロンがない", (k: string) => `1${k}`],
    ["版が空", (k: string) => `:${k}`],
    ["版が 0", (k: string) => `0:${k}`],
    ["版が先頭 0", (k: string) => `01:${k}`],
    ["版が 10 桁", (k: string) => `1234567890:${k}`],
    ["鍵の途中に空白", (k: string) => `1:${k.slice(0, 10)} ${k.slice(10)}`],
    ["鍵が base64url（- と _）", () => `1:${Buffer.alloc(32, 0xfb).toString("base64url")}`],
    ["鍵が 33 バイト", () => `1:${randomBytes(33).toString("base64")}`],
    ["鍵が 31 バイト", () => `1:${randomBytes(31).toString("base64")}`],
    ["鍵が空", () => "1:"],
    ["鍵が hex の 64 文字", () => `1:${randomBytes(32).toString("hex")}`],
  ])("%s は断り、文言に鍵の値を入れない", (_label, build) => {
    const k = key()
    const raw = build(k)
    const error = configError({ FIELD_ENCRYPTION_KEYS: raw, FIELD_ENCRYPTION_ACTIVE_KEY: "1" })
    const value = raw.split(":")[1]
    if (value) expect(error.message).not.toContain(value)
    expect(error.message).not.toContain(k)
  })

  it("base64 の末尾のビットが 0 でない（正規でない）表記の鍵を断る", () => {
    // 32 バイトの base64 は 44 文字で、最後の文字の下位 2 ビットは 0 でなければならない。別の文字に替えても同じバイト列になる
    const good = Buffer.alloc(32, 1).toString("base64")
    const last = good[42]
    const alt = last === "E" ? "F" : "E"
    const tweaked = good.slice(0, 42) + alt + "="
    expect(Buffer.from(tweaked, "base64").equals(Buffer.from(good, "base64"))).toBe(true)
    configError({ FIELD_ENCRYPTION_KEYS: `1:${tweaked}`, FIELD_ENCRYPTION_ACTIVE_KEY: "1" })
  })

  it("有効な版が書式の誤り・鍵の一覧にない値でも、鍵の値を文言に出さない", () => {
    const k = key()
    for (const active of ["abc", "1.5", "-1", "2", "1 2", "0x1"]) {
      const error = configError({ FIELD_ENCRYPTION_KEYS: `1:${k}`, FIELD_ENCRYPTION_ACTIVE_KEY: active })
      expect(error.message).not.toContain(k)
    }
  })
})

describe("FIELD_ENCRYPTION_WRITE の取り違え", () => {
  const base = { FIELD_ENCRYPTION_KEYS: `1:${key()}`, FIELD_ENCRYPTION_ACTIVE_KEY: "1" }

  it.each(["ON", "On", "true", "1", "yes", "enabled", "on ,", "o n"])(
    "%s は on とみなさず断る（黙って平文で書かない）",
    (value) => {
      configError({ ...base, FIELD_ENCRYPTION_WRITE: value })
    }
  )

  it("前後の空白があっても on は on として読む（空白だけは off）", () => {
    expect(resolveFieldKeyring({ ...base, FIELD_ENCRYPTION_WRITE: " on " }).writeEnabled).toBe(true)
    expect(resolveFieldKeyring({ ...base, FIELD_ENCRYPTION_WRITE: "   " }).writeEnabled).toBe(false)
  })
})

describe("環境の取り違え", () => {
  const dummy = Buffer.from("e2e-local-0123456789abcdef012345").toString("base64")

  it("開発用の鍵（DEV_FIELD_ENCRYPTION_KEYS）を明示しても、Vercel の production・preview では断る", () => {
    for (const VERCEL_ENV of ["production", "preview"]) {
      configError({ VERCEL_ENV, FIELD_ENCRYPTION_KEYS: DEV_FIELD_ENCRYPTION_KEYS, FIELD_ENCRYPTION_ACTIVE_KEY: "1" })
    }
  })

  it("e2e-local の印のある鍵は、版が 2 つあるうち片方でも、大文字小文字を変えても断る", () => {
    const upper = Buffer.from("E2E-LOCAL-0123456789ABCDEF012345").toString("base64")
    for (const d of [dummy, upper]) {
      configError({
        VERCEL_ENV: "production",
        FIELD_ENCRYPTION_KEYS: `1:${d},2:${key()}`,
        FIELD_ENCRYPTION_ACTIVE_KEY: "2",
      })
    }
  })

  it("VERCEL_ENV が production でも、鍵を 1 つも設定しなければ開発用の鍵にはならない", () => {
    configError({ VERCEL_ENV: "production" })
    configError({ VERCEL_ENV: "preview" })
    configError({ VERCEL_ENV: "something-new" })
    configError({ NODE_ENV: "production", VERCEL_ENV: "development" })
  })

  it("VERCEL_ENV=development では、ローカルと同じく鍵が空なら開発用の鍵を使う（Vercel の本番ではない）", () => {
    expect(resolveFieldKeyring({ VERCEL_ENV: "development" }).keys.get(1)).toBeDefined()
  })

  it("空白だけの値は未設定と同じに扱う（本番で空白だけなら断る）", () => {
    configError({ VERCEL_ENV: "production", FIELD_ENCRYPTION_KEYS: "   ", FIELD_ENCRYPTION_ACTIVE_KEY: "  " })
  })
})

describe("currentFieldKeyring（キャッシュ）", () => {
  const names = ["FIELD_ENCRYPTION_KEYS", "FIELD_ENCRYPTION_ACTIVE_KEY", "FIELD_ENCRYPTION_WRITE"] as const
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]))
  afterEach(() => {
    for (const n of names) {
      if (saved[n] === undefined) delete process.env[n]
      else process.env[n] = saved[n]
    }
  })

  it("設定を誤った後に直せば、次の呼び出しで直った設定になる（誤りをキャッシュしない）", () => {
    process.env.FIELD_ENCRYPTION_ACTIVE_KEY = "9"
    expect(() => currentFieldKeyring()).toThrow(FieldEncryptionConfigError)
    expect(() => currentFieldKeyring()).toThrow(FieldEncryptionConfigError)
    process.env.FIELD_ENCRYPTION_ACTIVE_KEY = saved.FIELD_ENCRYPTION_ACTIVE_KEY
    expect(() => currentFieldKeyring()).not.toThrow()
  })

  it("鍵だけ入れ替えても書き込みの切り替えだけ変えても、キャッシュが古い設定を返さない", () => {
    const k = key()
    process.env.FIELD_ENCRYPTION_KEYS = `1:${k}`
    process.env.FIELD_ENCRYPTION_ACTIVE_KEY = "1"
    process.env.FIELD_ENCRYPTION_WRITE = "on"
    expect(currentFieldKeyring().writeEnabled).toBe(true)
    process.env.FIELD_ENCRYPTION_WRITE = "off"
    expect(currentFieldKeyring().writeEnabled).toBe(false)
    const k2 = key()
    process.env.FIELD_ENCRYPTION_KEYS = `1:${k2}`
    expect(currentFieldKeyring().keys.get(1)!.toString("base64")).toBe(k2)
  })
})
