import { test, expect, type Page } from "@playwright/test"
import { getUser, seedGroup, skipDataMerge, testUUID } from "./fixtures/db-helpers"
import { USER_A_EMAIL } from "./fixtures/auth-helpers"
import { trpcMutation } from "./fixtures/trpc-helpers"

/**
 * 選んだ商品のグループの移動（#256。ログイン中）
 * E2E はローカルファースト（NEXT_PUBLIC_LOCAL_FIRST=true。#62 O9）で動く。移動はサーバーファーストだけで出す
 * （catalog「ローカルファーストではグループを移動の操作を出さない」）ので、ここでは出ないことを確かめる。
 * サーバーファーストの移動の流れは、useBulkItemActions のユニットテストで守る
 */

const cardButton = (page: Page, id: string) => page.getByTestId(`item-card-${id}`).getByRole("button")

async function longPress(page: Page, id: string) {
  await cardButton(page, id).hover()
  await page.mouse.down()
  await page.waitForTimeout(700)
  await page.mouse.up()
}

test.describe("選んだ商品のグループの移動", () => {
  test.describe.configure({ mode: "serial" })

  let userA: { id: string; name: string; email: string }

  test.beforeAll(async () => {
    userA = await getUser(USER_A_EMAIL)
  })

  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await skipDataMerge(page, userA.id)
    await page.evaluate(() => localStorage.setItem("selectedGroupId", "undefined"))
  })

  test("ローカルファーストでは、グループに入っていてもグループを移動の操作を出さない", async ({ page, request }) => {
    const suffix = testUUID().slice(0, 8)
    const groupId = testUUID()
    const groupName = `移動先${suffix}`
    await seedGroup({ groupId, groupName, ownerUserId: userA.id, inviteCode: `MV${suffix}`.slice(0, 8).toUpperCase() })
    const a = await trpcMutation<{ id: string }>(request, "catalog.createItem", { name: `移す牛乳${suffix}`, quantity: 3, tagIds: [] })
    const b = await trpcMutation<{ id: string }>(request, "catalog.createItem", { name: `移す卵${suffix}`, quantity: 1, tagIds: [] })

    await page.goto("/")
    await expect(page.getByTestId(`item-card-${a.id}`)).toBeVisible({ timeout: 15000 })
    // 所属グループのキャッシュに入った（移動先がある）ことを、グループの切り替えで確かめる
    await expect(page.getByRole("button", { name: groupName })).toBeVisible()

    await longPress(page, a.id)
    await cardButton(page, b.id).click()
    await expect(page.getByTestId("selection-count")).toHaveText("2 件を選択中")
    await expect(page.getByTestId("bulk-tag")).toBeVisible()
    await expect(page.getByTestId("bulk-move")).toHaveCount(0)
  })

  test("グループを変えると選ぶモードを抜ける", async ({ page, request }) => {
    const suffix = testUUID().slice(0, 8)
    const groupId = testUUID()
    const groupName = `切替${suffix}`
    await seedGroup({ groupId, groupName, ownerUserId: userA.id, inviteCode: `SW${suffix}`.slice(0, 8).toUpperCase() })
    const a = await trpcMutation<{ id: string }>(request, "catalog.createItem", { name: `選ぶ${suffix}`, quantity: 1, tagIds: [] })

    await page.goto("/")
    await expect(page.getByTestId(`item-card-${a.id}`)).toBeVisible({ timeout: 15000 })
    await longPress(page, a.id)
    await expect(page.getByTestId("selection-bar")).toBeVisible()

    await page.getByRole("button", { name: groupName }).click()
    await expect(page.getByTestId("selection-bar")).toBeHidden()
    await page.getByRole("button", { name: "個人", exact: true }).click()
    await expect(page.getByTestId(`item-card-${a.id}`)).toBeVisible()
    await expect(page.getByTestId("selection-bar")).toBeHidden()
    await expect(cardButton(page, a.id)).not.toHaveAttribute("aria-pressed", /.*/)
  })
})
