import { expect, test } from "../auth/fixtures/test"
import { addMember, createGroup, createSharedGroup, newcomer, openApp, type Person } from "./people"

/** グループのメンバーの一覧・外す・抜ける（G-12〜G-15） */

/** 開き直した一覧に、グループが 1 つもない */
async function expectNoGroups({ page }: Person): Promise<void> {
  await page.goto("/groups")
  await expect(page.getByTestId("groups-empty-state")).toBeVisible({ timeout: 30_000 })
}

test("オーナーは自分を外せず、入ったメンバーを外すと、2 人の画面からなくなる", async ({ browser }) => {
  test.setTimeout(180_000)
  const owner = await newcomer(browser, "見本 太郎")
  const member = await newcomer(browser, "見本 花子")
  await openApp(owner)
  await openApp(member)
  const groupId = await createGroup(owner, "見本の家族")
  const { page } = owner
  const members = page.getByTestId("group-members-section")
  const ownerRow = members.getByTestId(`group-member-${owner.userId}`)
  const memberRow = members.getByTestId(`group-member-${member.userId}`)

  // G-15: オーナーだけのときは、外すボタンが出ない
  await expect(ownerRow).toBeVisible()
  await expect(page.getByTestId("group-member-remove")).toHaveCount(0)

  // G-12: 入った人も一覧に出る。外すボタンは、オーナーでない人の行だけに出る
  await addMember(owner, member, groupId, "見本の家族")
  await page.goto(`/groups/${groupId}`)
  await expect(ownerRow).toBeVisible()
  await expect(memberRow).toBeVisible()
  await expect(members).toContainText("メンバー (2人)")
  await expect(ownerRow.getByTestId("group-member-remove")).toHaveCount(0)

  // G-13: 外すと、オーナーの一覧からも、外された人のグループからもなくなる
  await memberRow.getByTestId("group-member-remove").click()
  await page.getByTestId("group-remove-member-confirm").click()
  await expect(page.getByTestId("bottom-sheet")).toHaveCount(0)
  await expect(memberRow).toHaveCount(0)
  await expect(ownerRow).toBeVisible()
  await expectNoGroups(member)
})

test("メンバーが抜けると、本人のグループからも、オーナーの一覧からもなくなる", async ({ browser }) => {
  test.setTimeout(180_000)
  const { owner, member, groupId } = await createSharedGroup(browser, "見本の家族")
  const { page } = member

  // G-14
  await page.goto(`/groups/${groupId}`)
  await expect(page.getByTestId("group-members-section")).toBeVisible()
  await page.getByTestId("group-menu-button").click()
  await page.getByTestId("group-menu-leave").click()
  await page.getByTestId("group-leave-confirm").click()
  await page.waitForURL("**/groups")
  await expect(page.getByTestId(`group-item-${groupId}`)).toHaveCount(0)
  await expectNoGroups(member)

  await owner.page.goto(`/groups/${groupId}`)
  await expect(owner.page.getByTestId(`group-member-${owner.userId}`)).toBeVisible()
  await expect(owner.page.getByTestId(`group-member-${member.userId}`)).toHaveCount(0)
})
