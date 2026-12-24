import type { Page } from "@playwright/test"
import { test, expect } from "../fixtures/offline-browser"
import { createList, createListItem } from "../fixtures/test-data"
import { seedTable } from "../fixtures/test-helpers"
import { collectCspViolations, getCspViolations } from "../fixtures/csp"

async function waitForControl(page: Page) {
  await page.goto("/")
  await page.evaluate(() => navigator.serviceWorker.ready)
  // 初回は SW が制御していないので 1 回リロードする
  await page.reload()
  await page.waitForFunction(() => !!navigator.serviceWorker.controller)
}

test.describe("Service Worker (O1)", () => {
  test("O-11: /serwist/sw.js に Service-Worker-Allowed と no-cache が付く", async ({ request }) => {
    const res = await request.get("/serwist/sw.js")
    expect(res.status()).toBe(200)
    expect(res.headers()["service-worker-allowed"]).toBe("/")
    expect(res.headers()["cache-control"]).toMatch(/no-cache|no-store/)
  })

  test("/api/trpc と /api/auth のレスポンスは private, no-store", async ({ request }) => {
    const auth = await request.get("/api/auth/get-session")
    expect(auth.headers()["cache-control"]).toContain("no-store")
    const trpc = await request.get("/api/trpc/nonexistent")
    expect(trpc.headers()["cache-control"]).toContain("no-store")
  })

  test("O-1: ゲストはオンラインで一度開けば、オフラインでもリロードして表示できる", async ({ page, context }) => {
    await waitForControl(page)
    await context.setOffline(true)
    await page.reload()
    await expect(page.locator("body")).toBeVisible()
    await expect(page).not.toHaveURL(/~offline/)
    await expect(page.getByText("オフラインです")).toHaveCount(0)
    // 空の白紙ではなく、ホームの実際の内容（アプリシェル）が描画されている
    await expect(page.getByText("買いたいもの").first()).toBeVisible()
  })

  test("SW の登録とオフラインの表示で CSP（#71。worker-src 'self'）に違反しない", async ({ page, context }) => {
    await collectCspViolations(page)
    await waitForControl(page)
    expect(await getCspViolations(page), "SW の登録").toEqual([])
    await context.setOffline(true)
    await page.reload()
    await expect(page.getByText("買いたいもの").first()).toBeVisible()
    expect(await getCspViolations(page), "オフラインのリロード").toEqual([])
    await page.goto("/lists/never-visited-id").catch(() => {})
    await expect(page.getByText("オフラインです")).toBeVisible()
    expect(await getCspViolations(page), "/~offline のフォールバック").toEqual([])
  })

  test("O-1: オフラインでも、プリキャッシュ済みのページ（タグ管理）に遷移できる", async ({ page, context }) => {
    await waitForControl(page)
    await context.setOffline(true)
    await page.goto("/tags")
    await expect(page).not.toHaveURL(/~offline/)
    await expect(page.getByText("タグを追加")).toBeVisible()
  })

  test("O-2: 未訪問の URL はオフラインで /~offline のフォールバックになる", async ({ page, context }) => {
    await waitForControl(page)
    await context.setOffline(true)
    await page.goto("/lists/never-visited-id").catch(() => {})
    await expect(page.getByText("オフラインです")).toBeVisible()
  })

  test("API のレスポンスは Cache Storage に残らない", async ({ page }) => {
    await waitForControl(page)
    await page.evaluate(() => fetch("/api/auth/get-session"))
    const hasApi = await page.evaluate(async () => {
      for (const name of await caches.keys()) {
        const keys = await (await caches.open(name)).keys()
        if (keys.some((r) => new URL(r.url).pathname.startsWith("/api/"))) return true
      }
      return false
    })
    expect(hasApi).toBe(false)
  })

  test("/api/version は no-store で buildTime と minClientRelease を返す", async ({ request }) => {
    const res = await request.get("/api/version")
    expect(res.headers()["cache-control"]).toContain("no-store")
    const body = await res.json()
    expect(typeof body.buildTime).toBe("number")
    expect(body.minClientRelease).toBe(0)
  })

  test("O-14（簡易）: 最低リリース番号を上回るとき、強制更新のモーダルが出る", async ({ page }) => {
    await page.route("**/api/version", (route) =>
      route.fulfill({
        json: {
          buildTime: Number.MAX_SAFE_INTEGER,
          minClientRelease: Number.MAX_SAFE_INTEGER,
        },
      })
    )
    await page.goto("/")
    await expect(page.getByTestId("force-update-modal")).toBeVisible()
  })

  test("更新がなければ、更新トーストも強制更新モーダルも出ない", async ({ page }) => {
    await waitForControl(page)
    await expect(page.getByTestId("update-available-toast")).toHaveCount(0)
    await expect(page.getByTestId("force-update-modal")).toHaveCount(0)
  })

  test("O2: 旧 URL /lists/<id> は /lists/detail?id=<id> にリダイレクトされる", async ({ page }) => {
    await page.goto("/lists/legacy-id")
    await expect(page).toHaveURL(/\/lists\/detail\?id=legacy-id$/)
  })

  test("O2: 未訪問のリスト詳細（/lists/detail?id=…）もオフラインで開ける（/~offline にならない）", async ({ page, context }) => {
    await waitForControl(page)
    await context.setOffline(true)
    await page.goto("/lists/detail?id=never-visited-list")
    await expect(page.getByText("オフラインです")).toHaveCount(0)
    await expect(page).toHaveURL(/\/lists\/detail\?id=never-visited-list/)
    await expect(page.locator("body")).not.toBeEmpty()
  })

  test("未訪問のリストの作成画面（/lists/new?itemIds=…）もオフラインで開ける（/~offline にならない。#388）", async ({ page, context }) => {
    await waitForControl(page)
    await context.setOffline(true)
    await page.goto("/lists/new?itemIds=never-visited-a,never-visited-b")
    await expect(page.getByTestId("item-selector-submit")).toBeVisible()
    await expect(page.getByText("オフラインです")).toHaveCount(0)
    await expect(page).toHaveURL(/\/lists\/new\?itemIds=never-visited-a,never-visited-b$/)
  })

  test("O2: ゲストが作ったリストの詳細を、オフラインでも開いて、チェックでき、リロード後も残る", async ({ page, context }) => {
    await waitForControl(page)
    const list = createList({ name: "オフライン確認リスト" })
    const first = createListItem({ listId: list.id, name: "オフライン牛乳" })
    const second = createListItem({ listId: list.id, name: "オフライン卵" })
    await seedTable(page, "lists", [list])
    await seedTable(page, "listItems", [first, second])

    await context.setOffline(true)
    await page.goto(`/lists/detail?id=${list.id}`)

    await expect(page).not.toHaveURL(/~offline/)
    await expect(page.getByTestId("list-name")).toHaveText("オフライン確認リスト")
    await expect(page.getByTestId("unchecked-list")).toContainText("オフライン牛乳")
    await expect(page.getByTestId("unchecked-list")).toContainText("オフライン卵")

    // オフラインのままチェックすると、チェック済みに移る
    await page.getByTestId("unchecked-list").locator("label").filter({ hasText: "オフライン牛乳" }).click()
    await expect(page.getByTestId("checked-list")).toContainText("オフライン牛乳")

    // リロードしても（オフラインのまま）チェック状態が残る
    await page.reload()
    await expect(page.getByTestId("checked-list")).toContainText("オフライン牛乳")
    await expect(page.getByTestId("unchecked-list")).toContainText("オフライン卵")
  })
})
