import type { Page } from "@playwright/test"
import { test, expect } from "./fixtures/test"
import { E2E_ORIGIN } from "../ports"
import { loginWithOtp, openHomeAndWaitForMerge } from "./fixtures/auth-helpers"
import { e2eHeaders, testUUID } from "./fixtures/db-helpers"
import { syncPush } from "./fixtures/trpc-helpers"

/**
 * ログイン用のメールアドレスの変更（#462 の 2.3）。
 * ほかの端末をログアウトさせるので、このテストだけのユーザーで流す（作って 10 分以内のセッションも要る）
 */
test.use({ storageState: { cookies: [], origins: [] } })

async function mailbox(page: Page, email: string): Promise<{ otp: string | null; notices: { kind: string }[] }> {
  const res = await page.request.get(`${E2E_ORIGIN}/api/test/otp?email=${encodeURIComponent(email)}`, {
    headers: e2eHeaders(),
  })
  expect(res.ok()).toBe(true)
  return res.json()
}

// Scenario: 変えた後は新しいアドレスで同じアカウントに入る
test("アドレスを変えると、ほかの端末はログアウトし、新しいアドレスで同じアカウントに入れる", async ({ page, browser }) => {
  test.slow() // 3 つの端末でログインする
  const run = `${Date.now()}-${process.pid}`
  const oldEmail = `change-old-${run}@e2e-test.local`
  const newEmail = `change-new-${run}@e2e-test.local`
  const itemName = `アドレスを変える前の商品-${run}`

  const userId = await loginWithOtp(page, oldEmail)
  expect(
    await syncPush(page.request, [
      { entity: "item", entityId: testUUID(), type: "create", patch: { name: itemName, quantity: 1, tagIds: [] } },
    ])
  ).toEqual(["applied"])
  await openHomeAndWaitForMerge(page, userId, { reloads: false })

  const otherContext = await browser.newContext({ storageState: { cookies: [], origins: [] } })
  const otherPage = await otherContext.newPage()
  expect(await loginWithOtp(otherPage, oldEmail)).toBe(userId)
  await openHomeAndWaitForMerge(otherPage, userId, { reloads: false })

  await page.goto("/settings")
  await expect(page.getByTestId("account-email")).toHaveText(oldEmail)
  await page.getByTestId("change-email-button").click()
  await page.waitForURL("**/settings/change-email")
  await page.getByTestId("change-email-input").fill(newEmail)
  await page.getByTestId("change-email-send").click()
  await expect(page.getByTestId("change-email-sent")).toContainText(newEmail)
  await expect.poll(async () => (await mailbox(page, newEmail)).otp).not.toBeNull()
  await page.getByTestId("change-email-code").fill((await mailbox(page, newEmail)).otp!)
  await page.getByTestId("change-email-confirm").click()
  await expect(page.getByTestId("change-email-done")).toContainText(newEmail)

  await page.getByTestId("change-email-back").click()
  await expect(page.getByTestId("account-email")).toHaveText(newEmail)
  await expect
    .poll(async () => (await mailbox(page, oldEmail)).notices.map(({ kind }) => kind))
    .toContain("email-changed")

  // もう一方の端末はログアウトしている
  await otherPage.goto("/settings")
  await expect(otherPage.getByTestId("login-button")).toBeVisible()
  await expect(otherPage.getByTestId("account-email")).toHaveCount(0)
  await otherContext.close()

  const nextContext = await browser.newContext({ storageState: { cookies: [], origins: [] } })
  const nextPage = await nextContext.newPage()
  expect(await loginWithOtp(nextPage, newEmail)).toBe(userId)
  await openHomeAndWaitForMerge(nextPage, userId, { reloads: false })
  await expect(nextPage.getByText(itemName)).toBeVisible()
  await nextContext.close()
})
