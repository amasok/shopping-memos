import { expect, test } from "../auth/fixtures/test"
import { createGroup, newcomer, openApp } from "./people"

test("設定画面で表示名を変えるとグループのメンバー一覧に反映される", async ({ browser }) => {
  test.setTimeout(120_000)
  const owner = await newcomer(browser, "まえのなまえ")
  await openApp(owner)
  const groupId = await createGroup(owner, "見本の家族")
  const { page } = owner

  await page.goto("/settings")
  await expect(page.getByTestId("account-name")).toHaveText("まえのなまえ")
  await page.getByTestId("change-display-name-button").click()
  await page.getByTestId("display-name-input").fill("あたらしいなまえ")
  await page.getByTestId("display-name-submit").click()
  await expect(page.getByTestId("account-name")).toHaveText("あたらしいなまえ")

  await page.goto(`/groups/${groupId}`)
  await expect(page.getByTestId("group-members-section")).toContainText("あたらしいなまえ")
})
