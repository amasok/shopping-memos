import { test, expect } from "./fixtures/test"
import { addGroupMember, seedGroup, testUUID } from "./fixtures/db-helpers"
import { loginWithOtp } from "./fixtures/auth-helpers"

/**
 * 退会の申し込み → 知らせ → 取り消し（#360 の 4.4）。
 * 共有のユーザーに申し込みを残さないよう、このテストだけのユーザーで流す（作って 10 分以内のセッションも要る）
 */
test.use({ storageState: { cookies: [], origins: [] } })

test("退会を申し込むと、本人のどの画面にも、メンバーのグループの画面にも日付が出て、取り消すと消える", async ({
  page,
  browser,
}) => {
  const run = `${Date.now()}-${process.pid}`
  const owner = await loginWithOtp(page, `leave-owner-${run}@e2e-test.local`)
  const memberContext = await browser.newContext({ storageState: { cookies: [], origins: [] } })
  const memberPage = await memberContext.newPage()
  const member = await loginWithOtp(memberPage, `leave-member-${run}@e2e-test.local`)
  const groupId = testUUID()
  await seedGroup({ groupId, groupName: "退会テストの家族", ownerUserId: owner, inviteCode: testUUID().slice(0, 8) })
  await addGroupMember({ groupId, userId: member })

  await page.goto("/settings")
  await page.getByTestId("delete-account-button").click()
  await page.waitForURL("**/settings/delete-account")
  const choice = page.getByTestId(`deletion-choice-${groupId}`)
  await expect(choice).toContainText("退会テストの家族")

  // 選ばずに申し込むと、選び漏れを示すだけで申し込まない
  await page.getByTestId("deletion-confirmation").fill("退会")
  await page.getByTestId("deletion-submit").click()
  await expect(choice).toContainText("どうするかを選んでいないグループがあります")
  await expect(page.getByTestId("account-deletion-banner")).toHaveCount(0)

  await page.getByTestId(`deletion-delete-${groupId}`).check()
  await page.getByTestId("deletion-submit").click()
  // 鍵を開く間は、覆っている鍵の画面の中にも同じ知らせが出るので、ヘッダーのほうを見る
  const banner = page.locator("header").getByTestId("account-deletion-banner")
  await expect(banner).toContainText(/\d+月\d+日 以降にアカウントが消えます/)
  await expect(page.getByTestId("deletion-form")).toHaveCount(0)

  // 画面を開き直しても出る。メンバーには、グループが消える日が出る
  await page.goto("/")
  await expect(banner).toBeVisible()
  await memberPage.goto(`/groups/${groupId}`)
  const notice = memberPage.getByTestId("group-departure-notice")
  await expect(notice).toContainText(/このグループは \d+月\d+日 以降に消えます/)
  await expect(memberPage.getByTestId("account-deletion-banner")).toHaveCount(0)

  await banner.getByTestId("account-deletion-cancel").click()
  await expect(page.getByText("退会を取り消しました")).toBeVisible()
  await expect(banner).toHaveCount(0)
  await page.reload()
  await expect(page.getByTestId("header-title").or(page.getByRole("heading", { level: 1 })).first()).toBeVisible()
  await expect(banner).toHaveCount(0)
  await memberPage.reload()
  await expect(memberPage.getByTestId("group-name")).toBeVisible()
  await expect(notice).toHaveCount(0)
  await memberContext.close()
})
