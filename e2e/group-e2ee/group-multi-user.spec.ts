import { expect, test } from "../auth/fixtures/test"
import { addItem, createGroup, createSharedGroup, openItems, storedNames } from "./people"

/** 2 人のグループの商品の見え方（G-19・G-20） */

test("同じグループの商品はメンバーに見え、入っていないグループの商品は見えない", async ({ browser }) => {
  test.setTimeout(180_000)
  const { owner, member, groupId: sharedId } = await createSharedGroup(browser, "見本の家族")
  // 見えないはずの商品を先にサーバーへ届けておく（まだ届いていないだけ、にならないように）
  const privateId = await createGroup(owner, "見本の職場")
  await openItems(owner, privateId)
  await addItem(owner, "職場の豆乳")
  await openItems(owner, sharedId)
  await addItem(owner, "家族の牛乳")
  expect(await storedNames(owner, privateId)).toHaveLength(2)

  // G-19: 一緒に入っているグループの商品は見える
  await openItems(member, sharedId)
  const { page } = member
  await expect(page.getByText("家族の牛乳")).toBeVisible({ timeout: 30_000 })
  // G-20: 入っていないグループは、商品も名前も、画面に出ず、サーバーも返さない
  await expect(page.getByText("職場の豆乳")).toHaveCount(0)
  await expect(page.getByText("見本の職場")).toHaveCount(0)
  expect(await storedNames(member, sharedId)).toHaveLength(2)
  expect(await storedNames(member, privateId)).toEqual([])
})
