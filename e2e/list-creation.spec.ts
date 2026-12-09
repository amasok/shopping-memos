import { test, expect } from "@playwright/test"
import { seedTable, setupCleanPage } from "./fixtures/test-helpers"
import { createItem, createTag, resetIdCounter } from "./fixtures/test-data"

test.describe("買い物リスト作成", () => {
  test.beforeEach(async ({ page }) => {
    resetIdCounter()
    await setupCleanPage(page, "/lists")
  })

  test("D-1: リスト一覧の空状態", async ({ page }) => {
    const emptyState = page.locator("[data-testid='lists-empty-state']")
    await expect(emptyState).toBeVisible()
    await expect(emptyState).toContainText("進行中のリストがありません")
  })

  test("D-2: 既存アイテムからリスト作成 → 詳細へ遷移", async ({ page }) => {
    // まずアイテムを追加（ホームページから）
    await page.goto("/")
    await page.locator("[data-testid='fab-add-item']").click()
    await page.locator("[data-testid='bottom-sheet']").waitFor({ state: "visible" })
    await page.locator("[data-testid='item-name-input']").fill("牛乳")
    await page.locator("[data-testid='item-add-continue']").click()
    // フォームがリセットされる前に fill すると、リセットで消えてボタンが無効のままになる
    await expect(page.locator("[data-testid='item-name-input']")).toHaveValue("")
    await page.locator("[data-testid='item-name-input']").fill("パン")
    await page.locator("[data-testid='item-add-close']").click()
    await expect(page.locator("[data-testid='bottom-sheet']")).toBeHidden()

    // リスト作成ページへ遷移
    await page.goto("/lists/new")

    // アイテムが表示されるのを待つ
    await page.locator("[data-testid='existing-items-list']").waitFor({ state: "visible", timeout: 10000 })

    // アイテムを選択
    const itemList = page.locator("[data-testid='existing-items-list']")
    await itemList.locator("label").first().click()

    // リスト作成
    await page.locator("[data-testid='item-selector-submit']").click()

    // リスト詳細ページに遷移
    await expect(page).toHaveURL(/\/lists\//)
    await expect(page.locator("[data-testid='unchecked-section']")).toBeVisible({ timeout: 10000 })
  })

  test("D-3: リスト名設定付きリスト作成", async ({ page }) => {
    // アイテムを追加（ホームから）
    await page.goto("/")
    await page.locator("[data-testid='fab-add-item']").click()
    await page.locator("[data-testid='bottom-sheet']").waitFor({ state: "visible" })
    await page.locator("[data-testid='item-name-input']").fill("牛乳")
    await page.locator("[data-testid='item-add-close']").click()
    await expect(page.locator("[data-testid='bottom-sheet']")).toBeHidden()

    // リスト作成ページへ
    await page.goto("/lists/new")
    await page.locator("[data-testid='existing-items-list']").waitFor({ state: "visible", timeout: 10000 })

    // リスト名を設定
    await page.locator("[data-testid='list-name-input']").fill("スーパーで買い物")

    // アイテムを選択
    const itemList = page.locator("[data-testid='existing-items-list']")
    await itemList.locator("label").first().click()

    // リスト作成
    await page.locator("[data-testid='item-selector-submit']").click()

    // リスト詳細ページに遷移し、名前が表示される
    await expect(page).toHaveURL(/\/lists\//)
    await expect(page.locator("[data-testid='list-name']")).toContainText("スーパーで買い物")
  })

  test("D-7: リスト一覧に進捗が表示される", async ({ page }) => {
    // アイテムとリストを作成
    await page.goto("/")
    await page.locator("[data-testid='fab-add-item']").click()
    await page.locator("[data-testid='bottom-sheet']").waitFor({ state: "visible" })
    await page.locator("[data-testid='item-name-input']").fill("牛乳")
    await page.locator("[data-testid='item-add-close']").click()
    await expect(page.locator("[data-testid='bottom-sheet']")).toBeHidden()

    await page.goto("/lists/new")
    await page.locator("[data-testid='existing-items-list']").waitFor({ state: "visible", timeout: 10000 })
    await page.locator("[data-testid='existing-items-list']").locator("label").first().click()
    await page.locator("[data-testid='item-selector-submit']").click()
    await expect(page).toHaveURL(/\/lists\//)

    // リスト一覧に戻る
    await page.locator("[data-testid='back-button']").click()
    await expect(page).toHaveURL(/\/lists$/)

    // リスト一覧に進捗が「カゴに入れた」で表示される（#264）
    const listItem = page.locator("[data-testid='lists-list'] li").first()
    await expect(listItem).toBeVisible()
    await expect(listItem).toContainText("カゴに入れた 0/1")
  })
})

/** リストの作成画面の使い勝手（#260。ゲスト） */
test.describe("リストの作成画面の使い勝手", () => {
  test.beforeEach(async ({ page }) => {
    resetIdCounter()
    await setupCleanPage(page, "/")
  })

  test("名前を入れたまま作成すると入力した商品がリストに入る", async ({ page }) => {
    await page.goto("/lists/new")
    await page.getByTestId("tab-new").click()
    await page.getByPlaceholder("例: 牛乳").fill("自動で確定する牛乳")
    const submit = page.getByTestId("item-selector-submit")
    await expect(submit).toHaveText("1件をリストを作成")
    await submit.click()

    await expect(page).toHaveURL(/\/lists\/detail/)
    await expect(page.getByTestId("unchecked-list")).toContainText("自動で確定する牛乳", { timeout: 10000 })
  })

  test("何も選ばずに空のリストを作る", async ({ page }) => {
    await page.goto("/lists/new")
    const submit = page.getByTestId("item-selector-submit")
    await expect(submit).toHaveText("空のリストを作成")
    await submit.click()

    await expect(page).toHaveURL(/\/lists\/detail/)
    await expect(page.getByTestId("list-name")).toBeVisible({ timeout: 10000 })
    await expect(page.getByTestId("unchecked-section")).toHaveCount(0)
  })

  test("一覧が長くても作成のボタンが画面の中に見えている", async ({ page }) => {
    const items = Array.from({ length: 30 }, (_, i) => createItem({ name: `たくさん${i}` }))
    await seedTable(page, "items", items)
    await page.goto("/lists/new")
    const list = page.getByTestId("existing-items-list")
    await expect(list.locator("li")).toHaveCount(30)

    // 一覧の中ではスクロールしない
    const inner = await list.evaluate((el) => ({ scroll: el.scrollHeight, client: el.clientHeight }))
    expect(inner.scroll).toBeLessThanOrEqual(inner.client + 1)

    // 下までスクロールしなくても作成のボタンが画面の中にあり、押せる
    const submit = page.getByTestId("item-selector-submit")
    await expect(submit).toBeInViewport()
    await list.locator("label").first().click()
    await submit.click()
    await expect(page).toHaveURL(/\/lists\/detail/)
  })

  test("数量の ± と絞り込みのチップは 44px 以上", async ({ page }) => {
    await seedTable(page, "tags", [createTag({ id: "tag-a", name: "A" })])
    await seedTable(page, "items", [createItem({ name: "大きさ", tagIds: ["tag-a"] })])
    await page.goto("/lists/new")
    await expect(page.getByTestId("existing-items-list")).toBeVisible()

    const expectAtLeast44 = async (locator: ReturnType<typeof page.locator>) => {
      const box = await locator.boundingBox()
      expect(box).not.toBeNull()
      expect(box!.height).toBeGreaterThanOrEqual(44)
      expect(box!.width).toBeGreaterThanOrEqual(44)
    }
    await expectAtLeast44(page.getByRole("button", { name: "すべて", exact: true }))
    await expectAtLeast44(page.getByRole("button", { name: "A(1)" }))

    await page.getByTestId("tab-new").click()
    await expectAtLeast44(page.getByLabel("数量を減らす"))
    await expectAtLeast44(page.getByLabel("数量を増やす"))
    await expectAtLeast44(page.getByRole("button", { name: "A", exact: true }))
    await page.getByPlaceholder("例: 牛乳").fill("外す確認")
    await page.getByRole("button", { name: "リストに追加" }).click()
    await expectAtLeast44(page.getByRole("button", { name: "「外す確認」を外す" }))
  })

  test("リストへの追加のシートでも入力中の商品を確定する", async ({ page }) => {
    await page.goto("/lists/new")
    await page.getByTestId("item-selector-submit").click()
    await expect(page).toHaveURL(/\/lists\/detail/)

    await page.getByTestId("fab-add-item").click()
    await page.getByTestId("bottom-sheet").waitFor({ state: "visible" })
    const sheet = page.getByTestId("bottom-sheet")
    const submit = sheet.getByTestId("item-selector-submit")
    await expect(submit).toHaveText("商品を選ぶか名前を入力")
    await expect(submit).toBeDisabled()
    await sheet.getByPlaceholder("例: 牛乳").fill("シートのパン")
    await expect(submit).toHaveText("1件を追加")
    await submit.click()

    await expect(page.getByTestId("unchecked-list")).toContainText("シートのパン", { timeout: 10000 })
  })
})

