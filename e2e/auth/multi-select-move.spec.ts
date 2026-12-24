import type { Page } from "@playwright/test"
import { test, expect } from "./fixtures/test"
import { getUser, seedGroup, skipDataMerge, testUUID } from "./fixtures/db-helpers"
import { USER_A_EMAIL } from "./fixtures/auth-helpers"
import { syncPush } from "./fixtures/trpc-helpers"

/**
 * 選ぶモードとグループ（#256。ログイン中）
 * 「グループを移動」は #62 O11 で消した。グループに入っていても出ないことと、グループを変えると選ぶモードを抜けることを確かめる
 */

/** sync.push で個人の商品を作り、ID を返す（消した catalog.createItem の代わり） */
async function createItem(request: Parameters<typeof syncPush>[0], name: string, quantity: number): Promise<{ id: string }> {
  const id = testUUID()
  expect(await syncPush(request, [{ entity: "item", entityId: id, type: "create", patch: { name, quantity, tagIds: [] } }])).toEqual([
    "applied",
  ])
  return { id }
}

const cardButton = (page: Page, id: string) => page.getByTestId(`item-card-${id}`).getByRole("button")

/** 長押しする。時間を決めて待たず、選ばれたのを見てから指を離す（#386） */
async function longPress(page: Page, id: string) {
  await cardButton(page, id).hover()
  await page.mouse.down()
  await expect(cardButton(page, id)).toHaveAttribute("aria-pressed", "true")
  await page.mouse.up()
}

test.describe("選ぶモードとグループ", () => {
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

  test("グループに入っていても、グループを移動の操作を出さない", async ({ page, request }) => {
    const suffix = testUUID().slice(0, 8)
    const groupId = testUUID()
    const groupName = `移動先${suffix}`
    await seedGroup({ groupId, groupName, ownerUserId: userA.id, inviteCode: `MV${suffix}`.slice(0, 8).toUpperCase() })
    const a = await createItem(request, `移す牛乳${suffix}`, 3)
    const b = await createItem(request, `移す卵${suffix}`, 1)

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
    const a = await createItem(request, `選ぶ${suffix}`, 1)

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
