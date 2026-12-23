// @vitest-environment node
import { readFileSync } from "fs"
import path from "path"
import { describe, it, expect } from "vitest"
import {
  PERMISSIONS_POLICY,
  buildCsp,
  buildSecurityHeaders,
} from "../headers"

/** "a b; c d" → { a: ["b"], c: ["d"] } */
function parseCsp(csp: string): Record<string, string[]> {
  return Object.fromEntries(
    csp.split(";").map((d) => {
      const [name, ...values] = d.trim().split(/\s+/)
      return [name, values]
    })
  )
}

const headersOf = (isDev: boolean) =>
  Object.fromEntries(buildSecurityHeaders({ isDev }).map((h) => [h.key, h.value]))

describe("buildSecurityHeaders", () => {
  it("Issue #71 の各ヘッダを付ける", () => {
    const h = headersOf(false)
    expect(h["X-Frame-Options"]).toBe("DENY")
    expect(h["X-Content-Type-Options"]).toBe("nosniff")
    expect(h["Referrer-Policy"]).toBe("strict-origin-when-cross-origin")
    expect(h["Strict-Transport-Security"]).toMatch(/^max-age=63072000; includeSubDomains$/)
    expect(h["Permissions-Policy"]).toBe(PERMISSIONS_POLICY)
    expect(h["Content-Security-Policy"]).toBe(buildCsp({ isDev: false }))
  })

  it("同じヘッダを重複して付けない", () => {
    const keys = buildSecurityHeaders({ isDev: false }).map((h) => h.key)
    expect(new Set(keys).size).toBe(keys.length)
  })
})

describe("強制する CSP", () => {
  const prod = parseCsp(buildCsp({ isDev: false }))
  const dev = parseCsp(buildCsp({ isDev: true }))

  it("報告のみの CSP は出さない（目標のポリシーを強制に切り替えた）", () => {
    const keys = buildSecurityHeaders({ isDev: false }).map((h) => h.key)
    expect(keys).not.toContain("Content-Security-Policy-Report-Only")
    expect(keys.filter((k) => k === "Content-Security-Policy")).toHaveLength(1)
  })

  it("目標のポリシーの指令をすべて強制する", () => {
    expect(prod).toEqual({
      "default-src": ["'self'"],
      "script-src": ["'self'", "'unsafe-inline'", "https://challenges.cloudflare.com"],
      "style-src": ["'self'", "'unsafe-inline'"],
      "img-src": ["'self'", "data:", "blob:", "https:"],
      "font-src": ["'self'", "data:"],
      "connect-src": ["'self'"],
      "worker-src": ["'self'"],
      "manifest-src": ["'self'"],
      "frame-src": ["https://challenges.cloudflare.com"],
      "frame-ancestors": ["'none'"],
      "object-src": ["'none'"],
      "base-uri": ["'self'"],
      "form-action": ["'self'"],
    })
  })

  it("違反の報告先（report-uri / report-to）を持たない", () => {
    expect(prod["report-uri"]).toBeUndefined()
    expect(prod["report-to"]).toBeUndefined()
  })

  it("既定は self だけ", () => {
    expect(prod["default-src"]).toEqual(["'self'"])
  })

  it("Service Worker を塞がない（worker-src 'self'）", () => {
    expect(prod["worker-src"]).toEqual(["'self'"])
  })

  it("OGP の外部画像（https）を読み込める", () => {
    expect(prod["img-src"]).toEqual(expect.arrayContaining(["'self'", "https:", "data:"]))
    expect(prod["img-src"]).not.toContain("http:")
    expect(prod["img-src"]).not.toContain("*")
  })

  it("本番では eval と WebSocket を許可しない", () => {
    expect(prod["script-src"]).not.toContain("'unsafe-eval'")
    expect(prod["connect-src"]).toEqual(["'self'"])
  })

  it("開発時だけ eval（React の開発ビルド）と ws:（HMR）を許可する", () => {
    expect(dev["script-src"]).toContain("'unsafe-eval'")
    expect(dev["connect-src"]).toContain("ws:")
  })

  it("Turnstile（#61 A3a）のスクリプトと iframe だけを外から許可する", () => {
    expect(prod["script-src"]).toEqual(["'self'", "'unsafe-inline'", "https://challenges.cloudflare.com"])
    expect(prod["frame-src"]).toEqual(["https://challenges.cloudflare.com"])
  })

  it("埋め込み・フォーム送信先・object を制限する", () => {
    expect(prod["frame-ancestors"]).toEqual(["'none'"])
    expect(prod["form-action"]).toEqual(["'self'"])
    expect(prod["object-src"]).toEqual(["'none'"])
    expect(prod["base-uri"]).toEqual(["'self'"])
  })
})

describe("Permissions-Policy", () => {
  const policy = Object.fromEntries(
    PERMISSIONS_POLICY.split(",").map((p) => p.trim().split("="))
  )

  it("カメラは自分のサイトだけに許し（QR コードの読み取り。#300）、マイク・位置情報を止める", () => {
    expect(policy.camera).toBe("(self)")
    expect(policy.microphone).toBe("()")
    expect(policy.geolocation).toBe("()")
  })

  it("パスキー（WebAuthn）は self で許可し、塞がない", () => {
    expect(policy["publickey-credentials-get"]).toBe("(self)")
    expect(policy["publickey-credentials-create"]).toBe("(self)")
  })

  it("アプリが使うクリップボード・共有は制限しない", () => {
    expect(policy["clipboard-write"]).toBeUndefined()
    expect(policy["web-share"]).toBeUndefined()
  })
})

describe("next.config.ts", () => {
  it("全ルート（/:path*）にセキュリティヘッダを付ける", () => {
    const config = readFileSync(path.resolve(__dirname, "../../../../next.config.ts"), "utf-8")
    expect(config).toMatch(
      /source: "\/:path\*",\s*headers: buildSecurityHeaders\(\{ isDev: process\.env\.NODE_ENV === "development" \}\)/
    )
  })
})
