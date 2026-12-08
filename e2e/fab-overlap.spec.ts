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

  /** 2 つの要素が重ならない（上下どちらかに離れている） */
  async function expectNoOverlap(a: Locator, b: Locator) {
    const boxA = await a.boundingBox()
    const boxB = await b.boundingBox()
    expect(boxA).not.toBeNull()
    expect(boxB).not.toBeNull()
    const separated = boxA!.y + boxA!.height <= boxB!.y || boxB!.y + boxB!.height <= boxA!.y
    expect(separated).toBe(true)
  }

  for (const [label, checked] of [
    ["全部チェック", () => true],
    ["チェックが途中", (i: number) => i % 2 === 0],
  ] as const) {
    test(`リスト詳細（${label}）: 追加のボタンと購入完了のバーが重ならず、最後の行はどちらにも隠れない（#262）`, async ({ page }) => {
      const list = createList({ name: `重なりの確認 ${label}` })
      const entries = Array.from({ length: 12 }, (_, i) =>
        createListItem({ listId: list.id, name: `品${i + 1}`, checked: checked(i) })
      )
      await seedTable(page, "lists", [list])
      await seedTable(page, "listItems", entries)
      await page.goto(`/lists/detail?id=${list.id}`)
      const bar = page.locator("[data-testid='complete-bar']")
      await expect(bar).toBeVisible()
      const fab = page.locator("[data-testid='fab-add-item']")
      await expectNoOverlap(fab, bar)

      await scrollToBottom(page)
      await expectNoOverlap(fab, bar)
      const lastRow = page.locator("main li").last()
      await expectAboveFab(page, lastRow)
      const barBox = await bar.boundingBox()
      const rowBox = await lastRow.boundingBox()
      expect(rowBox!.y + rowBox!.height).toBeLessThanOrEqual(barBox!.y)
    })
  }
})
