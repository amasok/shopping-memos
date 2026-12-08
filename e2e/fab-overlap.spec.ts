import { test, expect, type Locator, type Page } from "@playwright/test"
import { seedTable, setupCleanPage } from "./fixtures/test-helpers"
import { createItem, createList, createListItem, resetIdCounter } from "./fixtures/test-data"

/**
 * 右下の追加ボタン (FAB) が、一番下の項目やボタンに重ならない (#258)。
 * 一番下までスクロールしたとき、最後の要素の下端が FAB の上端より上にあること
 */
test.describe("FAB と一番下の要素", () => {
  test.beforeEach(async ({ page }) => {
    resetIdCounter()
    await setupCleanPage(page, "/")
  })

  async function scrollToBottom(page: Page) {
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
    // スクロールが落ち着くまで待つ
    await page.waitForFunction(
      () => Math.ceil(window.scrollY + window.innerHeight) >= document.documentElement.scrollHeight - 1
    )
  }

  async function expectAboveFab(page: Page, target: Locator) {
    const fab = await page.locator("[data-testid='fab-add-item']").boundingBox()
    const box = await target.boundingBox()
    expect(fab).not.toBeNull()
    expect(box).not.toBeNull()
    expect(box!.y + box!.height).toBeLessThanOrEqual(fab!.y)
  }

  test("ホーム: 一番下までスクロールすると、最後のカードが FAB に隠れない", async ({ page }) => {
    const items = Array.from({ length: 15 }, (_, i) => createItem({ name: `商品${String(i + 1).padStart(2, "0")}` }))
    await seedTable(page, "items", items)
    await page.reload()
    await expect(page.locator("[data-testid='item-list'] > li")).toHaveCount(items.length)

    await scrollToBottom(page)
    await expectAboveFab(page, page.locator("[data-testid='item-list'] > li").last())
  })

  test("リスト詳細: 一番下までスクロールすると、「購入完了」が FAB に隠れない", async ({ page }) => {
    const list = createList({ name: "重なりの確認" })
    const entries = Array.from({ length: 12 }, (_, i) =>
      createListItem({ listId: list.id, name: `品${i + 1}`, checked: true })
    )
    await seedTable(page, "lists", [list])
    await seedTable(page, "listItems", entries)
    await page.goto(`/lists/detail?id=${list.id}`)
    const complete = page.locator("[data-testid='complete-button']")
    await expect(complete).toBeVisible()

    await scrollToBottom(page)
    await expectAboveFab(page, complete)
  })

  test("リスト詳細: チェックが途中でも、「買い物を完了」が FAB に隠れない", async ({ page }) => {
    const list = createList({ name: "途中の確認" })
    const entries = Array.from({ length: 12 }, (_, i) =>
      createListItem({ listId: list.id, name: `品${i + 1}`, checked: i % 2 === 0 })
    )
    await seedTable(page, "lists", [list])
    await seedTable(page, "listItems", entries)
    await page.goto(`/lists/detail?id=${list.id}`)
    const partial = page.locator("[data-testid='partial-complete-button']")
    await expect(partial).toBeVisible()

    await scrollToBottom(page)
    // 説明の文まで含めて、FAB より上にある
    await expectAboveFab(page, partial.locator("xpath=.."))
  })
})
