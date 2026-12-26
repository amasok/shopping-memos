import { type Browser, type Page } from "@playwright/test"
import { loginWithOtp } from "../auth/fixtures/auth-helpers"
import { testUUID } from "../auth/fixtures/db-helpers"
import { waitForEncryption } from "../auth/fixtures/e2ee-helpers"
import { expect } from "../auth/fixtures/test"
import { E2E_GROUP_E2EE_ORIGIN as ORIGIN } from "../ports"

/** 暗号化したグループの E2E（#300）の、利用者とグループの操作 */

export interface Person {
  page: Page
  userId: string
  email: string
}

/** 新しい利用者の端末。ログインして、個人のデータの準備まで済ませる */
export async function newcomer(browser: Browser, name: string): Promise<Person> {
  const context = await browser.newContext({ baseURL: ORIGIN })
  const page = await context.newPage()
  const email = `group-${testUUID()}@e2e-test.local`
  const userId = await loginWithOtp(page, email, { displayName: name, origin: ORIGIN })
  return { page, userId, email }
}

/** アプリを開く。個人のデータの暗号化が済むと、グループの切り替えの条件の 1 つを満たす */
export async function openApp({ page }: Person): Promise<void> {
  await page.goto("/")
  await waitForEncryption(page.request)
}

/** 「グループの暗号化の準備をする」が出ていれば済ませる（autoUnlock が鍵の画面を進める） */
export async function prepareIfAsked(page: Page): Promise<void> {
  const button = page.getByTestId("group-encryption-prepare")
  if (!(await button.waitFor({ timeout: 3_000 }).then(() => true, () => false))) return
  await button.click()
  await expect(page.getByTestId("group-encryption-setup")).toHaveCount(0, { timeout: 20_000 })
}

/** 画面から新しいグループ（最初から暗号化される）を作り、その画面を開いて、ID を返す */
export async function createGroup({ page }: Person, name: string): Promise<string> {
  await page.goto("/groups")
  await page.getByTestId("group-create-button").click()
  await page.getByTestId("group-create-name-input").fill(name)
  await page.getByTestId("group-create-submit").click()
  await page.locator('[data-testid^="group-item-"] a').first().click()
  await page.waitForURL(/\/groups\/[^/]+$/)
  return page.url().split("/").at(-1)!
}

/** グループの画面から、メールで招待する */
export async function inviteByEmail({ page }: Person, groupId: string, email: string): Promise<void> {
  await page.goto(`/groups/${groupId}`)
  await page.getByTestId("group-invite-button").click()
  await page.getByTestId("email-invite-input").fill(email)
  await page.getByTestId("email-invite-submit").click()
  await expect(page.getByTestId("email-invite-item")).toBeVisible()
}

/** 開いているグループの一覧で、届いた招待から参加を申し込む */
export async function requestJoin({ page }: Person): Promise<void> {
  await page.getByTestId("received-invite-join").click()
  await prepareIfAsked(page)
  await expect(async () => {
    const join = page.getByTestId("received-invite-join")
    if (await join.isVisible()) await join.click()
    await expect(page.getByTestId("received-invite-waiting")).toBeVisible({ timeout: 5_000 })
  }).toPass({ timeout: 30_000 })
}

/** 開いているグループの画面で、届いた申し込みを承認する */
export async function approveJoin({ page }: Person): Promise<void> {
  await page.getByTestId("join-request-approve").click()
  await expect(page.getByTestId("join-request")).toHaveCount(0)
}

/** グループを選んで、ホームの一覧を開く */
export async function openItems({ page }: Person, groupId: string): Promise<void> {
  await page.evaluate((id) => localStorage.setItem("selectedGroupId", id), groupId)
  await page.goto("/")
}
