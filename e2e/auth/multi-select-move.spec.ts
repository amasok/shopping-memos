import { test, expect, type Page } from "@playwright/test"
import { getUser, seedGroup, skipDataMerge, testUUID } from "./fixtures/db-helpers"
import { USER_A_EMAIL } from "./fixtures/auth-helpers"
import { trpcMutation, trpcQuery } from "./fixtures/trpc-helpers"

/**
 * 選んだ商品のグループの移動（#256。ログイン中・サーバーファースト）
 * 移動先に同じ名前・数量・メモで作ってから元を消し、タグは移動先の同じ名前のタグにつけ替える（なければ作る）
 */
type ServerItem = { id: string; name: string; quantity: number; memo: string | null; tags: { id: string; name: string }[] }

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

  test("個人の商品をグループに移し、タグを移動先のタグにつけ替える", async ({ page, request }) => {
    const suffix = testUUID().slice(0, 8)
    const groupId = testUUID()
    const groupName = `移動先${suffix}`
    await seedGroup({ groupId, groupName, ownerUserId: userA.id, inviteCode: `MV${suffix}`.slice(0, 8).toUpperCase() })
    const tagName = `冷凍${suffix}`
    const tag = await trpcMutation<{ id: string }>(request, "catalog.createTag", { name: tagName })
    const a = await trpcMutation<{ id: string }>(request, "catalog.createItem", {
      name: `移す牛乳${suffix}`,
      quantity: 3,
      memo: "低脂肪",
      tagIds: [tag.id],
    })
    const b = await trpcMutation<{ id: string }>(request, "catalog.createItem", {
      name: `移す卵${suffix}`,
      quantity: 1,
      tagIds: [tag.id],
    })
    const stay = await trpcMutation<{ id: string }>(request, "catalog.createItem", { name: `残るパン${suffix}`, quantity: 1, tagIds: [] })

    await page.goto("/")
    await expect(page.getByTestId(`item-card-${a.id}`)).toBeVisible({ timeout: 15000 })

    await longPress(page, a.id)
    await cardButton(page, b.id).click()
    await expect(page.getByTestId("selection-count")).toHaveText("2 件を選択中")
    await page.getByTestId("bulk-move").click()
    await expect(page.getByTestId("bottom-sheet-title")).toHaveText("移動先のグループ")
    await page.getByTestId(`move-target-${groupId}`).click()

    await expect(page.getByTestId("selection-bar")).toBeHidden({ timeout: 15000 })
    await expect(page.getByTestId(`item-card-${a.id}`)).toHaveCount(0)
    await expect(page.getByTestId(`item-card-${b.id}`)).toHaveCount(0)
    await expect(page.getByTestId(`item-card-${stay.id}`)).toBeVisible()

    // 移動先に同じ名前・数量・メモでできて、移動先の同じ名前のタグが 1 つだけできている
    const moved = await trpcQuery<ServerItem[]>(request, "catalog.getItems", { groupId })
    const movedA = moved.find((i) => i.name === `移す牛乳${suffix}`)
    const movedB = moved.find((i) => i.name === `移す卵${suffix}`)
    expect(movedA).toMatchObject({ quantity: 3, memo: "低脂肪" })
    expect(movedB).toBeTruthy()
    expect(movedA!.tags.map((t) => t.name)).toEqual([tagName])
    expect(movedA!.tags[0].id).not.toBe(tag.id)
    expect(movedB!.tags[0].id).toBe(movedA!.tags[0].id)
    const groupTags = await trpcQuery<{ id: string; name: string }[]>(request, "catalog.getTags", { groupId })
    expect(groupTags.filter((t) => t.name === tagName)).toHaveLength(1)

    // 画面でもグループに切り替えると出る
    // 移動先のシートは閉じるアニメーション（300ms）の間 DOM に残り、同じ名前のボタンが 2 つになるので、消えるのを待つ
    await expect(page.getByTestId(`move-target-${groupId}`)).toBeHidden()
    await page.getByRole("button", { name: groupName }).click()
    await expect(page.getByTestId("item-list")).toContainText(`移す牛乳${suffix}`)
    await expect(page.getByTestId("item-list")).toContainText(tagName)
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
    await expect(page.getByTestId("bulk-move")).toBeVisible()

    await page.getByRole("button", { name: groupName }).click()
    await expect(page.getByTestId("selection-bar")).toBeHidden()
    await page.getByRole("button", { name: "個人", exact: true }).click()
    await expect(page.getByTestId(`item-card-${a.id}`)).toBeVisible()
    await expect(page.getByTestId("selection-bar")).toBeHidden()
    await expect(cardButton(page, a.id)).not.toHaveAttribute("aria-pressed", /.*/)
  })
})
