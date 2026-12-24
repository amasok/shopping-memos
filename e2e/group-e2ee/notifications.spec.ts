import type { Page } from "@playwright/test"
import { expect, test } from "../auth/fixtures/test"
import { createGroup, inviteByEmail, newcomer, openApp, requestJoin } from "./people"

/**
 * お知らせ（#376）を、招待する人と参加する人の端末の画面から確かめる。
 * 参加の申し込みは暗号化したグループにしかないので、スイッチを on にしたサーバー（group-e2ee）で流す
 */

/** 横にはみ出さない */
async function expectNoOverflow(page: Page): Promise<void> {
  const { scroll, client } = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }))
  expect(scroll).toBeLessThanOrEqual(client)
}

test("参加の申し込みがオーナーのホームに出て、一覧で見ると消え、承認すると済みになる", async ({ browser }) => {
  test.setTimeout(180_000)
  const owner = await newcomer(browser, "見本 太郎")
  const guest = await newcomer(browser, "見本 花子")
  await openApp(owner)
  await openApp(guest)
  const groupId = await createGroup(owner, "見本の家族")
  await inviteByEmail(owner, groupId, guest.email)

  // 招待された人のホームにも出て、押すと招待の画面へ移る。申し込むと、招待のお知らせは済みになる
  await guest.page.goto("/")
  await guest.page.getByTestId("home-notices").getByRole("link", { name: /グループへの招待が届いています/ }).click()
  await guest.page.waitForURL("**/groups")
  await requestJoin(guest)

  const { page } = owner
  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto("/")
  const homeNotice = page.getByTestId("home-notices").getByTestId("notice-join_requested")
  await expect(homeNotice).toContainText("「見本の家族」に、参加の申し込みが届いています")
  const bell = page.getByTestId("notification-bell")
  await expect(bell).toHaveAccessibleName("お知らせ 1 件")
  await expectNoOverflow(page)
  const [title, refresh, bellBox] = await Promise.all(
    [page.getByRole("heading", { level: 1 }), page.getByTestId("sync-refresh-button"), bell].map((each) =>
      each.boundingBox()
    )
  )
  expect(title!.x + title!.width).toBeLessThanOrEqual(refresh!.x)
  expect(refresh!.x + refresh!.width).toBeLessThanOrEqual(bellBox!.x)
  expect(bellBox!.x + bellBox!.width).toBeLessThanOrEqual(320)

  // 一覧を開くと、見たことになる
  const marked = page.waitForResponse((res) => res.url().includes("notifications.markRead") && res.ok())
  await bell.click()
  await page.waitForURL("**/notifications")
  const listed = page.getByTestId("notice-list").getByTestId("notice-join_requested")
  await expect(listed.getByTestId("notice-unread")).toBeVisible()
  await expectNoOverflow(page)
  await marked
  await page.getByRole("link", { name: "戻る" }).click()
  await expect(bell).toHaveAccessibleName("お知らせ")
  await expect(page.getByTestId("home-notices")).toHaveCount(0)

  // 開き直しても、見たまま残る。押すとグループの画面が開き、そこで承認する
  await page.goto("/notifications")
  await expect(listed).toBeVisible()
  await expect(listed.getByTestId("notice-unread")).toHaveCount(0)
  await listed.getByRole("link").click()
  await page.waitForURL(`**/groups/${groupId}`)
  await page.getByTestId("join-request-approve").click()
  await expect(page.getByTestId("join-request")).toHaveCount(0)
  await page.goto("/notifications")
  await expect(listed).toContainText("対応は終わっています")
  await expect(listed.getByRole("link")).toHaveCount(0)

  // 申し込んだ人には承認が届き、閉じると開き直しても出ない
  await guest.page.goto("/")
  const approved = guest.page.getByTestId("home-notices").getByTestId("notice-join_approved")
  await expect(approved).toBeVisible()
  const closed = guest.page.waitForResponse((res) => res.url().includes("notifications.markRead") && res.ok())
  await approved.getByRole("button", { name: "閉じる" }).click()
  await expect(approved).toHaveCount(0)
  await closed
  const reread = guest.page.waitForResponse((res) => res.url().includes("notifications.list") && res.ok())
  await guest.page.reload()
  await reread
  await expect(guest.page.getByTestId("fab-add-item")).toBeVisible()
  await expect(guest.page.getByTestId("home-notices")).toHaveCount(0)
})
