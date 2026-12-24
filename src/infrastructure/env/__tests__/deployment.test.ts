// @vitest-environment node
import { describe, expect, it } from "vitest"
import { decodeBase64Key, hasDummyMarker, isDeployed, isVercelDeployment } from "../deployment"

describe("環境の判定（#388）", () => {
  it.each([
    [{}, false, false],
    [{ NODE_ENV: "development" }, false, false],
    [{ NODE_ENV: "test" }, false, false],
    [{ VERCEL_ENV: "" }, false, false],
    [{ VERCEL_ENV: "development" }, false, false],
    [{ VERCEL_ENV: "preview" }, true, true],
    [{ VERCEL_ENV: "production" }, true, true],
    [{ VERCEL_ENV: "staging" }, true, false],
    [{ NODE_ENV: "production" }, true, false],
    [{ VERCEL_ENV: "development", NODE_ENV: "production" }, true, false],
  ])("%j は isDeployed=%s・isVercelDeployment=%s", (env, deployed, vercel) => {
    expect(isDeployed(env)).toBe(deployed)
    expect(isVercelDeployment(env)).toBe(vercel)
  })
})

describe("ダミーの印（#388）", () => {
  it.each(["not-for-production", "dev-only", "e2e-ci-only", "e2e-local", "test-only", "TEST-ONLY"])(
    "%s を、文字列でもバイト列でも見つける",
    (marker) => {
      const value = `x-${marker}-x`
      expect(hasDummyMarker(value)).toBe(true)
      expect(hasDummyMarker(Buffer.from(value))).toBe(true)
    }
  )

  it("印のない値は通す", () => {
    expect(hasDummyMarker("s".repeat(32))).toBe(false)
    expect(hasDummyMarker(Buffer.alloc(32, 0xff))).toBe(false)
  })
})

describe("base64 の 32 バイトの鍵（#388）", () => {
  it("32 バイトなら読む", () => {
    const key = Buffer.alloc(32, 7)
    expect(decodeBase64Key(key.toString("base64"))).toEqual(key)
  })

  it.each([
    ["空", ""],
    ["31 バイト", Buffer.alloc(31, 7).toString("base64")],
    ["33 バイト", Buffer.alloc(33, 7).toString("base64")],
    ["末尾の = がない", Buffer.alloc(32, 7).toString("base64").replace("=", "")],
    ["base64url の文字", Buffer.alloc(32, 0xff).toString("base64").replaceAll("/", "_")],
    ["余りのビットが 0 でない", `${"A".repeat(42)}B=`],
    ["改行が付いている", `${Buffer.alloc(32, 7).toString("base64")}\n`],
  ])("%sなら null", (_, encoded) => {
    expect(decodeBase64Key(encoded)).toBeNull()
  })
})
