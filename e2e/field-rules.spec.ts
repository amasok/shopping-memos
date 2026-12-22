import { test, expect, type Page } from "@playwright/test"
import { setupCleanPage } from "./fixtures/test-helpers"

/**
 * 名前の規則（#299 の 3.2）。使えない名前は、保存の前に欄の下で理由を出す（ゲストも同じ）。
 * E2E_SCREENSHOT_DIR を指定すると、理由の出た画面をスマホの幅で保存する
 */
test.use({ viewport: { width: 390, height: 844 } })

const INVISIBLE = "\u200b\u200b"

async function shot(page: Page, name: string) {
  const dir = process.env.E2E_SCREENSHOT_DIR
  if (dir) await page.screenshot({ path: `${dir}/${name}.png`, animations: "disabled" })
}

test.beforeEach(async ({ page }) => {
  await setupCleanPage(page, "/")
})

test("見えない文字だけの商品は作れず、直せば作れる", async ({ page }) => {
  await page.getByTestId("fab-add-item").click()
  const name = page.getByTestId("item-name-input")
  await name.fill(INVISIBLE)
  await page.getByTestId("item-add-close").click()
  await expect(page.getByTestId("field-error")).toContainText("見えない文字だけの")
  await shot(page, "20-item-invisible-name")

  await name.fill("牛乳")
  await page.getByTestId("item-add-close").click()
  await expect(page.getByTestId("bottom-sheet")).toBeHidden()
  await expect(page.getByText("牛乳")).toBeVisible()
})

test("見えない文字だけのタグは作れない", async ({ page }) => {
  await page.goto("/tags")
  await page.getByTestId("tag-add-button").click()
  await page.getByTestId("tag-name-input").fill(INVISIBLE)
  await page.getByTestId("tag-add-submit").click()
  await expect(page.getByTestId("field-error")).toContainText("見えない文字だけの")
  await shot(page, "21-tag-invisible-name")
})
