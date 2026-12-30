import { expect, test } from "../auth/fixtures/test"
import { addItem, createGroup, newcomer, openApp, openItems } from "./people"

/** 1 人の中での、個人とグループの商品の分かれ方（G-16〜G-18） */

test("個人・グループ・ほかのグループの商品は、選んでいるものだけが見える", async ({ browser }) => {
  test.setTimeout(180_000)
  const person = await newcomer(browser, "見本 太郎")
  await openApp(person)
  const scopes = [
    { groupId: undefined, itemName: "個人の卵" },
    { groupId: await createGroup(person, "見本の家族"), itemName: "家族の牛乳" },
    { groupId: await createGroup(person, "見本の職場"), itemName: "職場の豆乳" },
  ]
  for (const { groupId, itemName } of scopes) {
    await openItems(person, groupId)
    await addItem(person, itemName)
  }

  // G-16: 個人ではグループの商品が、G-17: グループでは個人の商品が、G-18: ほかのグループの商品が出ない
  const { page } = person
  for (const { groupId, itemName } of scopes) {
    await openItems(person, groupId)
    await expect(page.getByText(itemName)).toBeVisible()
    for (const other of scopes) {
      if (other.itemName !== itemName) await expect(page.getByText(other.itemName)).toHaveCount(0)
    }
  }
})
