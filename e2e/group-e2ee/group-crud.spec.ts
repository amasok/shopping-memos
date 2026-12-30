import { expect, test } from "../auth/fixtures/test"
import { createGroup, newcomer, openApp } from "./people"

/** グループを作る・一覧で見る・名前を変える・消す（G-1〜G-4） */

test("作ったグループが一覧に出て、オーナーが名前を変えられ、消すと一覧からなくなる", async ({ browser }) => {
  test.setTimeout(120_000)
  const owner = await newcomer(browser, "見本 太郎")
  await openApp(owner)
  const { page } = owner

  // G-1: 画面から作る（createGroup が、シートが閉じて一覧に出た名前を押して開く）
  const groupId = await createGroup(owner, "変更前のグループ")

  // G-2: 開き直した一覧にも出る
  await page.goto("/groups")
  const listed = page.getByTestId("groups-list").getByTestId(`group-item-${groupId}`)
  await expect(listed).toContainText("変更前のグループ")

  // G-3: 名前を変える。開き直しても、一覧でも、変えた名前になる
  await page.goto(`/groups/${groupId}`)
  await expect(page.getByTestId("group-members-section")).toBeVisible()
  const name = page.getByTestId("group-name")
  await expect(name).toContainText("変更前のグループ")
  await name.click()
  await page.getByTestId("group-name-input").fill("変更後のグループ")
  await page.getByTestId("group-name-save").click()
  await expect(name).toContainText("変更後のグループ")
  await page.reload()
  await expect(name).toContainText("変更後のグループ")
  await page.goto("/groups")
  await expect(listed).toContainText("変更後のグループ", { timeout: 30_000 })

  // G-4: 消すと一覧に移り、読み込み直しても出ない
  await page.goto(`/groups/${groupId}`)
  await expect(page.getByTestId("group-members-section")).toBeVisible()
  await page.getByTestId("group-menu-button").click()
  await page.getByTestId("group-menu-delete").click()
  await page.getByTestId("group-delete-confirm").click()
  await page.waitForURL("**/groups")
  await page.reload()
  await expect(page.getByTestId("groups-empty-state")).toBeVisible({ timeout: 30_000 })
  await expect(listed).toHaveCount(0)
})
