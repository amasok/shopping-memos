import { expect, test } from "../auth/fixtures/test"
import { createGroup, inviteByEmail, newcomer, openApp, openItems, requestJoin, storedNames } from "./people"

/**
 * グループのデータの暗号化（#300）を、2 人の端末の画面から確かめる。
 * 利用者は実行ごとに新しく作るので、ほかのテストのデータに触らない
 */

test.describe("グループのデータの暗号化", () => {
  test.setTimeout(180_000)

  test("招待した人が申し込んで承認されると、前からある商品も読める", async ({ browser }) => {
    const owner = await newcomer(browser, "見本 太郎")
    const guest = await newcomer(browser, "見本 花子")
    await openApp(owner)
    await openApp(guest)

    // 新しいグループは最初から暗号化される
    const groupId = await createGroup(owner, "見本の家族")
    await openItems(owner, groupId)
    await owner.page.getByTestId("fab-add-item").click()
    await owner.page.getByTestId("item-name-input").fill("招待の前の卵")
    await owner.page.getByTestId("item-add-close").click()
    await expect(owner.page.getByText("招待の前の卵")).toBeVisible()

    await inviteByEmail(owner, groupId, guest.email)
    // 8 文字のコードの入り口はない
    await expect(owner.page.getByText("招待コード")).toHaveCount(0)

    await guest.page.goto("/groups")
    await requestJoin(guest)
    const number = (await guest.page.getByTestId("confirmation-number").textContent())!

    await owner.page.goto(`/groups/${groupId}`)
    const request = owner.page.getByTestId("join-request")
    await expect(request).toContainText("見本 花子")
    // 2 人の画面の確認番号がそろう
    await expect(request.getByTestId("confirmation-number")).toHaveText(number)
    await owner.page.getByTestId("join-request-approve").click()
    await expect(request).toHaveCount(0)

    await guest.page.goto("/groups")
    await expect(guest.page.getByText("見本の家族")).toBeVisible({ timeout: 30_000 })
    await openItems(guest, groupId)
    await expect(guest.page.getByText("招待の前の卵")).toBeVisible({ timeout: 30_000 })

    const names = await storedNames(guest, groupId)
    expect(names).toHaveLength(2)
    for (const name of names) expect(name).toMatch(/^e1\.g/)
  })
})
