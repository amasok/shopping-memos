import { test, expect } from "@playwright/test"
import { collectCspViolations, getCspViolations } from "./fixtures/csp"
import { seedTable, setupCleanPage } from "./fixtures/test-helpers"
import { createItem, resetIdCounter } from "./fixtures/test-data"

/**
 * セキュリティヘッダ（#71）
 * - 全ルートにヘッダが付く
 * - CSP は強制（Content-Security-Policy）で、主要な画面で違反しない。報告のみの CSP は出さない
 */

const EXPECTED = {
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
}

test.describe("セキュリティヘッダ", () => {
  for (const path of ["/", "/lists", "/settings", "/login", "/~offline"]) {
    test(`${path} にセキュリティヘッダが付く`, async ({ page }) => {
      const res = await page.goto(path)
      expect(res).not.toBeNull()
      const headers = res!.headers()
      for (const [key, value] of Object.entries(EXPECTED)) {
        expect(headers[key]).toBe(value)
      }
      const csp = headers["content-security-policy"]
      for (const directive of ["default-src 'self'", "worker-src 'self'", "frame-ancestors 'none'", "object-src 'none'"]) {
        expect(csp).toContain(directive)
      }
      expect(headers["content-security-policy-report-only"]).toBeUndefined()
      expect(headers["permissions-policy"]).toContain("publickey-credentials-get=(self)")
      expect(headers["strict-transport-security"]).toContain("max-age=")
    })
  }

  test("API と SW のスクリプトにもヘッダが付き、SW 用のヘッダは残る", async ({ request }) => {
    const api = await request.get("/api/version")
    expect(api.headers()["x-content-type-options"]).toBe("nosniff")
    expect(api.headers()["x-frame-options"]).toBe("DENY")

    const sw = await request.get("/serwist/sw.js")
    expect(sw.headers()["x-content-type-options"]).toBe("nosniff")
    expect(sw.headers()["service-worker-allowed"]).toBe("/")
  })

  test("主要な画面で CSP に違反しない", async ({ page }) => {
    await collectCspViolations(page)

    for (const path of ["/", "/lists", "/lists/new", "/tags", "/history", "/settings", "/login", "/groups", "/notifications", "/privacy", "/terms", "/~offline"]) {
      await page.goto(path)
      // CSP の違反は「起きないこと」で、待つ相手の出来事がない。遅れて読むものまで出そろうのを、通信が静まることで見る（#386）
      // eslint-disable-next-line no-restricted-syntax -- 上の理由
      await page.waitForLoadState("networkidle")
      expect(await getCspViolations(page), `${path} の CSP 違反`).toEqual([])
    }

    // 検出のしくみ自体が動くことの確認: http の画像は img-src で許可していないので、強制で拒否される
    await page.evaluate(() => {
      const img = document.createElement("img")
      img.id = "csp-check"
      img.src = "http://example.invalid/csp-check.png"
      document.body.appendChild(img)
    })
    await expect.poll(() => getCspViolations(page)).toEqual([expect.stringContaining("img-src")])
  })

  test("OGP の外部画像（https）は CSP に違反せず表示される", async ({ page }) => {
    resetIdCounter()
    await collectCspViolations(page)
    await setupCleanPage(page, "/")
    await page.route("**/api/ogp**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          url: "https://example.com",
          title: "Example Domain",
          description: "This is an example page.",
          image: "https://example.com/og.png",
          siteName: "Example",
        }),
      })
    )
    // 1x1 の PNG
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
      "base64"
    )
    await page.route("https://example.com/og.png", (route) =>
      route.fulfill({ status: 200, contentType: "image/png", body: png })
    )

    await seedTable(page, "items", [createItem({ name: "参考商品", memo: "https://example.com" })])
    await page.reload()

    const img = page.locator("[data-testid='ogp-preview'] img")
    await expect(img).toBeVisible()
    await expect.poll(() => img.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(1)
    expect(await getCspViolations(page)).toEqual([])
  })
})
