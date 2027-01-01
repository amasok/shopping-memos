import { expect, test, type Page } from "@playwright/test"
import { createItem, createList } from "./fixtures/test-data"
import { seedTable, setupCleanPage } from "./fixtures/test-helpers"

/** まとめて追加（#493）。ゲスト・Service Worker なし */
const rowOf = (page: Page, name: string) => page.getByRole("checkbox", { name, exact: true })

test.describe("まとめて追加", () => {
  test("リストの一覧から開き、貼り付けて、要らない行を外して追加すると、リストの詳細に移る", async ({ page }) => {
    await setupCleanPage(page, "/lists")
    await page.getByTestId("lists-paste-button").click()
    await expect(page).toHaveURL(/\/lists\/paste$/)
    await page.getByTestId("paste-text").fill("・牛乳\n- [ ] 卵\n\nパン")
    await page.getByTestId("paste-parse").click()
    await expect(page.getByTestId("paste-row")).toHaveText(["牛乳", "卵", "パン"])
    // 見た目の箱を押す（入力は隠してある）
    await page.getByTestId("paste-row").filter({ hasText: "卵" }).locator("label").click()
    await expect(rowOf(page, "卵")).not.toBeChecked()
    await page.getByTestId("paste-submit").click()

    await expect(page).toHaveURL(/\/lists\/detail\?id=/)
    await expect(page.getByTestId("unchecked-section")).toContainText("牛乳")
    await expect(page.getByTestId("unchecked-section")).toContainText("パン")
    await expect(page.getByTestId("unchecked-section")).not.toContainText("卵")
    // 戻る操作で、追加の画面に戻らない
    await page.goBack()
    await expect(page).toHaveURL(/\/lists$/)
  })

  test("進行中のリストを選んでおき、リストにある商品は外しておく", async ({ page }) => {
    await setupCleanPage(page)
    const list = createList({ name: "週末" })
    await seedTable(page, "lists", [list])
    await seedTable(page, "items", [createItem({ name: "卵", quantity: 3 })])
    await page.goto("/lists/paste")
    await page.getByTestId("paste-text").fill("卵")
    await page.getByTestId("paste-parse").click()
    await expect(page.getByTestId(`paste-target-${list.id}`)).toBeChecked()
    await page.getByTestId("paste-submit").click()
    await expect(page).toHaveURL(new RegExp(`/lists/detail\\?id=${list.id}`))

    await page.goto("/lists/paste")
    await page.getByTestId("paste-text").fill("卵\n牛乳")
    await page.getByTestId("paste-parse").click()
    await expect(page.getByTestId("paste-row").filter({ hasText: "卵" })).toContainText("リストにあります")
    await expect(rowOf(page, "卵")).not.toBeChecked()
    await expect(page.getByTestId("paste-submit")).toHaveText("1件を追加")
  })

  test("リンクやタグの行を並べても、通信もスクリプトも動かない", async ({ page }) => {
    await setupCleanPage(page, "/lists/paste")
    const requests: string[] = []
    page.on("request", (request) => requests.push(request.url()))
    let dialogs = 0
    page.on("dialog", (dialog) => {
      dialogs += 1
      void dialog.dismiss()
    })
    await page.getByTestId("paste-text").fill("https://ogp.example.com/recipe\n<img src=x onerror=alert(1)>")
    await page.getByTestId("paste-parse").click()
    await expect(page.getByTestId("paste-row").first()).toContainText("リンクだけの行は追加できません")
    await expect(rowOf(page, "https://ogp.example.com/recipe")).toBeDisabled()
    await expect(page.getByTestId("paste-row").nth(1)).toHaveText("<img src=x onerror=alert(1)>")
    await expect(page.getByTestId("paste-submit")).toBeEnabled()
    expect(requests.filter((url) => /example\.com|\/api\/ogp/.test(url))).toEqual([])
    expect(dialogs).toBe(0)
  })

  test("Service Worker がない端末で共有すると、サーバーは文を返さずに画面へ移し、貼り付けを案内する", async ({ page }) => {
    await setupCleanPage(page)
    const posted = page.waitForResponse((response) => new URL(response.url()).pathname === "/share")
    await page.evaluate(() => {
      const form = Object.assign(document.createElement("form"), { method: "POST", action: "/share" })
      form.append(Object.assign(document.createElement("input"), { name: "text", value: "ひみつの牛乳" }))
      document.body.append(form)
      form.submit()
    })
    const response = await posted
    expect(response.status()).toBe(303)
    expect(response.headers()["cache-control"]).toContain("no-store")
    await expect(page.getByText("共有された文を受け取れませんでした。もう一度共有するか、ここに貼り付けてください")).toBeVisible()
    await expect(page).toHaveURL(/\/lists\/paste$/)
    await expect(page.locator("body")).not.toContainText("ひみつの牛乳")
  })
})
