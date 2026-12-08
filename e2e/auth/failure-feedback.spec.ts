import { test, expect, type Page } from "@playwright/test"
import { getUser, skipDataMerge } from "./fixtures/db-helpers"
import { USER_A_EMAIL } from "./fixtures/auth-helpers"

/**
 * 書き込みに失敗したときの知らせ（#259。openspec の ui-feedback）
 *
 * ログイン中（サーバーファースト）に、商品の作成の tRPC を通信のエラーにして、トーストが出て
 * シートと入力が残ることを確かめる。page.route は Service Worker 経由の通信に効かないので SW を止める
 */
test.use({ serviceWorkers: "block" })

let userA: { id: string }

/** 個人モード（グループを選んでいない）で、DataMerge をスキップして開く */
async function openPersonal(page: Page, userId: string) {
  await page.goto("/")
  await skipDataMerge(page, userId)
  await page.evaluate(() => localStorage.setItem("selectedGroupId", "undefined"))
  await page.goto("/")
}

test.describe("書き込みの失敗の知らせ（ログイン中）", () => {
  test.beforeAll(async () => {
    userA = await getUser(USER_A_EMAIL)
  })

  test("商品の追加に失敗するとトーストが出て、シートは開いたままで入力が残る", async ({ page }) => {
    const name = `失敗する商品-${Date.now().toString(36)}`
    await openPersonal(page, userA.id)

    await page.route("**/api/trpc/**catalog.createItem**", (route) => route.abort("connectionfailed"))

    await page.getByTestId("fab-add-item").click()
    await page.getByTestId("bottom-sheet").waitFor({ state: "visible" })
    await page.getByTestId("item-name-input").fill(name)
    await page.getByTestId("item-memo-input").fill("メモ")
    await page.getByTestId("item-add-close").click()

    const toast = page.getByRole("alert").filter({ hasText: "保存できませんでした" })
    await expect(toast).toBeVisible({ timeout: 15000 })
    await expect(toast).toHaveText(/保存できませんでした。もう一度お試しください/)
    await expect(page.getByTestId("bottom-sheet")).toBeVisible()
    await expect(page.getByTestId("item-name-input")).toHaveValue(name)
    await expect(page.getByTestId("item-memo-input")).toHaveValue("メモ")
    await expect(page.getByTestId("item-add-close")).toBeEnabled()

    // 通信が戻れば、同じ入力のまま押し直して保存できる
    await page.unroute("**/api/trpc/**catalog.createItem**")
    await page.getByTestId("item-add-close").click()
    await expect(page.getByTestId("item-list")).toContainText(name, { timeout: 15000 })
  })
})
