import { expect, test } from "../auth/fixtures/test"
import { newcomer, openApp, storedNames } from "./people"

/** グループの暗号化の準備（公開鍵の登録）がまだの人の、グループの作成（#438） */

const REGISTRATION = /groupKeys\.registerIdentity/

test("準備がまだの人は、作成のシートで準備してから、最初から暗号化されたグループを作れる", async ({ browser }) => {
  test.setTimeout(120_000)
  const owner = await newcomer(browser, "見本 太郎")
  const { page } = owner
  // 登録は鍵を開いた後に裏で進むので、届かないようにして、準備がまだの端末にする
  await page.route(REGISTRATION, (route) => route.abort())
  await openApp(owner)

  await page.goto("/groups")
  await page.getByTestId("group-create-button").click()
  await page.getByTestId("group-create-name-input").fill("見本の家族")
  const prepare = page.getByTestId("group-create-not-ready").getByTestId("group-encryption-prepare")
  // 端末の鍵がまだ開いていない間は「少し待ってから」と断られるので、準備を求められるまで押し直す
  await expect(async () => {
    await page.getByTestId("group-create-submit").click({ timeout: 5_000 })
    await expect(prepare).toBeVisible({ timeout: 5_000 })
  }).toPass({ timeout: 30_000 })
  await expect(page.getByTestId("group-create-not-ready")).toContainText("先に、グループの暗号化の準備をしてください")

  // 鍵の画面は autoUnlock が進める。済むとシートに戻り、入れた名前は残っている
  await page.unroute(REGISTRATION)
  await prepare.click()
  await expect(page.getByTestId("group-create-not-ready")).toHaveCount(0, { timeout: 20_000 })
  await expect(page.getByTestId("group-create-name-input")).toHaveValue("見本の家族")
  await page.getByTestId("group-create-submit").click()
  await page.getByTestId("bottom-sheet").waitFor({ state: "hidden" })

  // 断られた分は作られておらず、できたグループは 1 つだけ
  const created = page.locator('[data-testid^="group-item-"]')
  await expect(created).toHaveCount(1)
  await expect(created).toContainText("見本の家族")
  const groupId = (await created.getAttribute("data-testid"))!.replace("group-item-", "")
  expect(await storedNames(owner, groupId)).toEqual([expect.stringMatching(/^e1\.g/)])
})
