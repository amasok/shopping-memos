import type { Page } from "@playwright/test"
import { test, expect } from "./fixtures/test"
import { countUserDbRows, seedItems, getUser, skipDataMerge, testUUID } from "./fixtures/db-helpers"
import { USER_A_EMAIL } from "./fixtures/auth-helpers"

/**
 * リストの詳細の「元に戻す」（ログイン中。#257・#262。openspec の list-detail）
 * 外す・購入完了の取り消しが、サーバー（tRPC）でもゲストと同じに動くことを確かめる
 *
 * ほかのテストのデータと混ざらないよう、名前は毎回ユニークにする
 */

const suffix = Date.now().toString(36)
const name = (label: string) => `${label}-${suffix}`

let userA: { id: string }

/** 個人モード（グループを選んでいない）で、DataMerge をスキップして開く */
async function openPersonal(page: Page, userId: string) {
  await page.goto("/")
  await skipDataMerge(page, userId)
  await page.evaluate(() => localStorage.setItem("selectedGroupId", "undefined"))
  await page.goto("/")
}

/** 既存のアイテムを選んでリストを作り、リスト詳細に遷移する。リストの ID を返す */
async function createListFrom(page: Page, itemNames: string[]) {
  await page.goto("/lists/new")
  await page.getByTestId("existing-items-list").waitFor({ state: "visible", timeout: 15000 })
  for (const n of itemNames) {
    await page.getByTestId("existing-items-list").locator("label").filter({ hasText: n }).click()
  }
  await page.getByTestId("item-selector-submit").click()
  await expect(page).toHaveURL(/\/lists\/detail\?id=/, { timeout: 15000 })
  await page.getByTestId("unchecked-section").waitFor({ state: "visible", timeout: 15000 })
  return new URL(page.url()).searchParams.get("id")!
}

test.describe("リストの詳細の元に戻す（ログイン中）", () => {
  test.beforeAll(async () => {
    userA = await getUser(USER_A_EMAIL)
  })

  test("外して元に戻すと何も書かず、知らせが消えるまで待つとリストから外す", async ({ page }) => {
    const [keep, drop] = [name("戻す"), name("外す")]
    await seedItems({ userId: userA.id, items: [keep, drop].map((n) => ({ id: testUUID(), name: n })) })
    await openPersonal(page, userA.id)
    await expect(page.getByTestId("item-list")).toContainText(drop)
    const listId = await createListFrom(page, [keep, drop])
    const savedItems = () => countUserDbRows(page, userA.id, "listItems", { listId })
    // 知らせの時間（5 秒）を待たずに進める。開く前に入れると、Dexie が偽の Date を日時と見分けられず、
    // 同期で届いた商品が一覧に出ないので、開いた後に入れる（#386）
    await page.clock.install()

    // 元に戻すと、知らせの時間を過ぎてもリストに残っている
    await page.getByRole("button", { name: `「${keep}」をリストから外す` }).click()
    await expect(page.getByTestId("unchecked-list")).not.toContainText(keep)
    await page.getByTestId("toast-action").click()
    await expect(page.getByTestId("unchecked-list")).toContainText(keep)
    await page.clock.fastForward(6000)
    await expect(page.getByTestId("unchecked-list")).toContainText(keep)
    expect(await savedItems()).toBe(2)

    // 外して待つと、読み込み直してもリストに無く、「買いたいもの」に戻る。
    // 端末の DB への書き込みを待ってから読み込み直す。元に戻したほうの書き込みが残っていれば、それより先に終わっている
    await page.getByRole("button", { name: `「${drop}」をリストから外す` }).click()
    await expect(page.getByTestId("toast")).toContainText(drop)
    await page.clock.fastForward(6000)
    await expect(page.getByTestId("toast")).toBeHidden()
    await expect.poll(savedItems).toBe(1)
    await page.reload()
    await expect(page.getByTestId("unchecked-list")).toContainText(keep, { timeout: 15000 })
    await expect(page.getByTestId("unchecked-list")).not.toContainText(drop)
    await page.goto("/")
    await expect(page.getByTestId("item-list")).toContainText(drop, { timeout: 15000 })
  })

  test("購入完了を元に戻すとリストが進行中に戻って詳細が開き、未チェックの商品は買いたいものに残る", async ({ page }) => {
    const [bought, left] = [name("買った"), name("残り")]
    await seedItems({ userId: userA.id, items: [bought, left].map((n) => ({ id: testUUID(), name: n })) })
    await openPersonal(page, userA.id)
    await expect(page.getByTestId("item-list")).toContainText(bought)
    const listId = await createListFrom(page, [bought, left])
    await page.getByTestId("unchecked-list").locator("label").filter({ hasText: bought }).click()
    await expect(page.getByTestId("checked-list")).toContainText(bought)
    await expect(page.getByTestId("complete-button")).toHaveText("購入完了 (1件)")

    await page.getByTestId("complete-button").click()

    await expect(page).toHaveURL(/\/history$/, { timeout: 15000 })
    await expect(page.getByRole("status")).toContainText("購入完了にしました", { timeout: 15000 })
    await page.getByTestId("toast-action").click()

    await expect(page).toHaveURL(new RegExp(`/lists/detail\\?id=${listId}`), { timeout: 15000 })
    await expect(page.getByTestId("checked-list")).toContainText(bought, { timeout: 15000 })
    await expect(page.getByTestId("unchecked-section")).toHaveCount(0)
    await page.goto("/history")
    await expect(page.getByTestId("history-list").or(page.getByTestId("history-empty-state"))).toBeVisible({ timeout: 15000 })
    await expect(page.getByTestId(`history-item-${listId}`)).toHaveCount(0)
    await page.goto("/")
    await expect(page.getByTestId("item-list")).toContainText(left, { timeout: 15000 })
  })
})
