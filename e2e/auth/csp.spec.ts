import { test, expect } from "./fixtures/test"
import { collectCspViolations, getCspViolations } from "../fixtures/csp"
import { getUser, skipDataMerge } from "./fixtures/db-helpers"
import { USER_A_EMAIL } from "./fixtures/auth-helpers"

/**
 * ログイン済みの画面で、強制の CSP（#71）に違反しない。
 * 同期（/api/trpc の sync）とセッションの取得（/api/auth）が connect-src 'self' で通ること
 */
test.describe("CSP（ログイン済み）", () => {
  test("同期とグループの画面で CSP に違反しない", async ({ page }) => {
    const userA = await getUser(USER_A_EMAIL)
    await collectCspViolations(page)
    await page.goto("/")
    await skipDataMerge(page, userA.id)

    // ログイン中の画面は tRPC（connect-src 'self'）でサーバーのデータを読む。応答が返ったことまで確かめる
    const trpc = page.waitForResponse((res) => res.url().includes("/api/trpc/") && res.ok())
    await page.reload()
    await trpc
    await page.waitForLoadState("networkidle")
    expect(await getCspViolations(page), "/ の CSP 違反").toEqual([])

    for (const path of ["/lists", "/groups", "/notifications", "/settings", "/tags", "/history"]) {
      await page.goto(path)
      await page.waitForLoadState("networkidle")
      expect(await getCspViolations(page), `${path} の CSP 違反`).toEqual([])
    }
  })
})
