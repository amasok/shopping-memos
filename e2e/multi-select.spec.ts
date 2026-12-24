import { test, expect, type Page, type TestInfo } from "@playwright/test"
import { seedTable, setupCleanPage } from "./fixtures/test-helpers"
import { createItem, createList, createTag, resetIdCounter } from "./fixtures/test-data"

/**
 * 商品の長押しで選ぶモードと一括の操作（#256。ゲスト）
 *
 * Playwright にタッチの長押しの操作は無いので、Mobile Chrome では pointerType: "touch" の
 * pointerdown を送り、選ばれてから pointerup と click を送る。デスクトップは本物のマウスで押し続ける
 */
const isTouch = (testInfo: TestInfo) => testInfo.project.name === "Mobile Chrome"

const cardButton = (page: Page, id: string) => page.getByTestId(`item-card-${id}`).getByRole("button")

/** 長押しする。時間を決めて待たず、選ばれたのを見てから指を離す（#386） */
async function longPress(page: Page, id: string, testInfo: TestInfo) {
  const button = cardButton(page, id)
  if (isTouch(testInfo)) {
    const init = { pointerType: "touch", isPrimary: true, button: 0, pointerId: 1, bubbles: true }
    await button.dispatchEvent("pointerdown", init)
    await expect(button).toHaveAttribute("aria-pressed", "true")
    await button.dispatchEvent("pointerup", init)
    await button.dispatchEvent("click")
  } else {
    await button.hover()
    await page.mouse.down()
    await expect(button).toHaveAttribute("aria-pressed", "true")
    await page.mouse.up()
  }
}

const bar = (page: Page) => page.getByTestId("selection-bar")

test.describe("商品を選ぶモード（ゲスト）", () => {
  const veg = createTag({ id: "tag-veg", name: "野菜" })
  const milk = createItem({ id: "item-milk", name: "牛乳", quantity: 3, memo: "低脂肪" })
  const egg = createItem({ id: "item-egg", name: "卵" })
  const bread = createItem({ id: "item-bread", name: "パン" })

  test.beforeEach(async ({ page }) => {
    resetIdCounter()
    await setupCleanPage(page, "/")
    await seedTable(page, "tags", [veg])
    await seedTable(page, "items", [milk, egg, bread])
    await page.reload()
    await expect(page.getByTestId("item-list")).toContainText("パン")
  })

  test("長押しで選ぶモードに入り、編集のシートは開かない", async ({ page }, testInfo) => {
    await longPress(page, milk.id, testInfo)
    await expect(bar(page)).toBeVisible()
    await expect(page.getByTestId("selection-count")).toHaveText("1 件を選択中")
    await expect(cardButton(page, milk.id)).toHaveAttribute("aria-pressed", "true")
    await expect(page.getByTestId("fab-add-item")).toBeHidden()

    // タップでほかの商品も選べる
    await cardButton(page, egg.id).click()
    await expect(page.getByTestId("selection-count")).toHaveText("2 件を選択中")
    // 後のタップまで反映されたので、離したときの click が届いていれば、もう効いている。
    // 牛乳の選択は外れず、編集のシートも開いていない
    await expect(cardButton(page, milk.id)).toHaveAttribute("aria-pressed", "true")
    await expect(page.getByTestId("bottom-sheet")).toBeHidden()

    // Esc で抜ける
    await page.keyboard.press("Escape")
    await expect(bar(page)).toBeHidden()
    await expect(page.getByTestId("fab-add-item")).toBeVisible()
  })

  test("ヒントは初めに出て、一度長押しすると開き直しても出ない", async ({ page }, testInfo) => {
    await expect(page.getByTestId("long-press-hint")).toContainText("商品を長押しすると、まとめて選べます")
    await longPress(page, milk.id, testInfo)
    await expect(page.getByTestId("long-press-hint")).toBeHidden()
    await page.reload()
    await expect(page.getByTestId("item-list")).toContainText("パン")
    await expect(page.getByTestId("long-press-hint")).toBeHidden()
  })

  test("ヒントを閉じると開き直しても出ない", async ({ page }) => {
    await page.getByRole("button", { name: "ヒントを閉じる" }).click()
    await expect(page.getByTestId("long-press-hint")).toBeHidden()
    await page.reload()
    await expect(page.getByTestId("item-list")).toContainText("パン")
    await expect(page.getByTestId("long-press-hint")).toBeHidden()
  })

  test("削除は確認を出し、キャンセルなら何も消さず、削除するで選んだ商品だけを消す", async ({ page }, testInfo) => {
    await longPress(page, milk.id, testInfo)
    await cardButton(page, egg.id).click()

    await page.getByTestId("bulk-delete").click()
    await expect(page.getByText("選んだ 2 件の商品を削除しますか？")).toBeVisible()
    await page.getByRole("button", { name: "キャンセル" }).click()
    await expect(page.getByTestId("selection-count")).toHaveText("2 件を選択中")

    await page.getByTestId("bulk-delete").click()
    await page.getByRole("button", { name: "削除する" }).click()
    await expect(bar(page)).toBeHidden()
    const list = page.getByTestId("item-list")
    await expect(list).toContainText("パン")
    await expect(list).not.toContainText("牛乳")
    await expect(list).not.toContainText("卵")
  })

  test("タグをまとめてつけても、数量とメモは変わらない", async ({ page }, testInfo) => {
    await longPress(page, milk.id, testInfo)
    await cardButton(page, egg.id).click()
    await page.getByTestId("bulk-tag").click()
    await page.getByTestId(`bulk-tag-option-${veg.id}`).click()
    await page.getByTestId("bulk-tag-apply").click()
    await expect(bar(page)).toBeHidden()

    const milkCard = page.getByTestId(`item-card-${milk.id}`)
    await expect(milkCard).toContainText("野菜")
    await expect(milkCard).toContainText("低脂肪")
    await expect(milkCard).toContainText("×3")
    await expect(page.getByTestId(`item-card-${egg.id}`)).toContainText("野菜")
    await expect(page.getByTestId(`item-card-${bread.id}`)).not.toContainText("野菜")
  })

  test("新しいタグをシートで作ってつける", async ({ page }, testInfo) => {
    await longPress(page, bread.id, testInfo)
    await page.getByTestId("bulk-tag").click()
    await page.getByPlaceholder("新しいタグ").fill("お菓子")
    await page.getByTestId("bulk-tag-new-add").click()
    await page.getByTestId("bulk-tag-apply").click()
    await expect(bar(page)).toBeHidden()
    await expect(page.getByTestId(`item-card-${bread.id}`)).toContainText("お菓子")
  })

  test("リストを作ると、作成画面で選んだ商品が選ばれている", async ({ page }, testInfo) => {
    await longPress(page, milk.id, testInfo)
    await cardButton(page, bread.id).click()
    await page.getByTestId("bulk-create-list").click()
    await expect(page).toHaveURL(/\/lists\/new\?itemIds=item-milk,item-bread/)
    await expect(page.getByTestId("item-selector-submit")).toContainText("2件")
  })

  test("選んだ商品を既存の進行中のリストに追加すると、一覧から消えてリストに出る（#293）", async ({ page }, testInfo) => {
    const open = createList({ id: "list-open", name: "週末の買い物" })
    const done = createList({ id: "list-done", name: "先週の買い物", status: "completed" })
    await seedTable(page, "lists", [open, done])
    await page.reload()
    await expect(page.getByTestId("item-list")).toContainText("パン")

    await longPress(page, milk.id, testInfo)
    await cardButton(page, bread.id).click()
    await page.getByTestId("bulk-add-to-list").click()
    // 進行中のリストだけが出る
    const targets = page.getByTestId("add-to-list-targets")
    await expect(targets.getByRole("button")).toHaveCount(1)
    await expect(targets).toContainText("週末の買い物")
    await expect(targets).toContainText("0 件")
    await page.getByTestId("add-to-list-target-list-open").click()

    await expect(bar(page)).toBeHidden()
    await expect(page.getByTestId("bottom-sheet")).toBeHidden()
    await expect(page.getByTestId(`item-card-${milk.id}`)).toHaveCount(0)
    await expect(page.getByTestId(`item-card-${bread.id}`)).toHaveCount(0)
    await expect(page.getByTestId(`item-card-${egg.id}`)).toBeVisible()

    await page.goto(`/lists/detail?id=${open.id}`)
    const unchecked = page.getByTestId("unchecked-list")
    await expect(unchecked).toContainText("牛乳")
    await expect(unchecked).toContainText("パン")
    await expect(unchecked).not.toContainText("卵")
  })

  test("ゲストにはグループを移動の操作を出さない", async ({ page }, testInfo) => {
    await longPress(page, milk.id, testInfo)
    await expect(bar(page)).toBeVisible()
    await expect(page.getByTestId("bulk-move")).toHaveCount(0)
  })
})
