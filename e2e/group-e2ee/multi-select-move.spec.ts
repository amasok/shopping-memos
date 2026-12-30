import type { Page } from "@playwright/test"
import { expect, test } from "../auth/fixtures/test"
import { addItem, createGroup, newcomer, openApp, openItems } from "./people"

/**
 * 選ぶモードとグループ（#256。ログイン中）
 * 「グループを移動」は #62 O11 で消した。グループに入っていても出ないことと、グループを変えると選ぶモードを抜けることを確かめる
 */

const cardButton = (page: Page, name: string) =>
  page.getByTestId("item-list").getByRole("listitem").filter({ hasText: name }).getByRole("button")

/** 長押しする。時間を決めて待たず、選ばれたのを見てから指を離す（#386） */
async function longPress(page: Page, name: string) {
  await cardButton(page, name).hover()
  await page.mouse.down()
  await expect(cardButton(page, name)).toHaveAttribute("aria-pressed", "true")
  await page.mouse.up()
}

test("グループに入っていてもグループを移動の操作を出さず、グループを変えると選ぶモードを抜ける", async ({ browser }) => {
  test.setTimeout(120_000)
  const person = await newcomer(browser, "見本 太郎")
  await openApp(person)
  await createGroup(person, "見本の家族")
  await openItems(person)
  await addItem(person, "見本の牛乳")
  await addItem(person, "見本の卵")

  const { page } = person
  await openItems(person)
  await expect(cardButton(page, "見本の牛乳")).toBeVisible()
  // 所属グループのキャッシュに入った（移動先がある）ことを、グループの切り替えで確かめる
  const group = page.getByRole("button", { name: "見本の家族" })
  await expect(group).toBeVisible()

  await longPress(page, "見本の牛乳")
  await cardButton(page, "見本の卵").click()
  await expect(page.getByTestId("selection-count")).toHaveText("2 件を選択中")
  await expect(page.getByTestId("bulk-tag")).toBeVisible()
  await expect(page.getByTestId("bulk-move")).toHaveCount(0)

  await group.click()
  await expect(page.getByTestId("selection-bar")).toBeHidden()
  await page.getByRole("button", { name: "個人", exact: true }).click()
  for (const name of ["見本の牛乳", "見本の卵"]) {
    await expect(cardButton(page, name)).toBeVisible()
    await expect(cardButton(page, name)).not.toHaveAttribute("aria-pressed", /.*/)
  }
  await expect(page.getByTestId("selection-bar")).toBeHidden()
})
