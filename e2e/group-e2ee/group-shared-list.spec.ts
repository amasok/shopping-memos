import { waitForSyncQueueEmpty } from "../auth/fixtures/db-helpers"
import { expect, test } from "../auth/fixtures/test"
import { createSharedGroup, openItems } from "./people"

/** Preview で手で確かめていた項目（e2e/auth/preview-checklist.spec.ts）の #9 */

test("グループのリストで、アイテムとタグを追加でき、メンバーにも見える", async ({ browser }) => {
  test.setTimeout(180_000)
  const { owner, member, groupId } = await createSharedGroup(browser, "見本の家族")
  const { page } = owner
  const [tag, first, added] = ["見本のタグ", "見本の牛乳", "リストの中で足した卵"]

  // タグを作る（グループのタグ）
  await openItems(owner, groupId, "/tags")
  await page.getByTestId("tag-add-button").click()
  await page.getByTestId("tag-name-input").fill(tag)
  await page.getByTestId("tag-add-submit").click()
  await expect(page.getByTestId("tag-list")).toContainText(tag)

  // そのタグを付けてアイテムを追加する
  await page.goto("/")
  await page.getByTestId("fab-add-item").click()
  await page.getByTestId("item-name-input").fill(first)
  await page.getByTestId("item-form").getByRole("button", { name: tag, exact: true }).click()
  await page.getByTestId("item-add-close").click()
  await expect(page.getByTestId("item-list")).toContainText(first)

  // リストを作り、リストの中からもアイテムを（タグ付きで）追加する
  await page.goto("/lists/new")
  await page.getByTestId("existing-items-list").locator("label").filter({ hasText: first }).click()
  await page.getByTestId("item-selector-submit").click()
  await page.waitForURL(/\/lists\/detail\?id=/)
  await expect(page.getByTestId("unchecked-list")).toContainText(first)
  const { pathname, search, searchParams } = new URL(page.url())
  await page.getByTestId("fab-add-item").click()
  await page.getByTestId("tab-new").click()
  await page.getByTestId("bottom-sheet").getByLabel("商品名").fill(added)
  await page.getByTestId("bottom-sheet").getByRole("button", { name: tag, exact: true }).click()
  await page.getByRole("button", { name: "リストに追加" }).click()
  await page.getByTestId("item-selector-submit").click()
  await expect(page.getByTestId("unchecked-list")).toContainText(added)
  await expect(page.getByTestId("unchecked-list")).toContainText(first)
  // 端末の DB に書いてから送るので、送り終わるのを待つ
  await waitForSyncQueueEmpty(page, owner.userId)

  // グループのメンバーにも、同じリスト・アイテム・タグが見える
  await openItems(member, groupId, "/lists")
  await expect(member.page.getByTestId(`list-item-${searchParams.get("id")}`)).toBeVisible({ timeout: 30_000 })
  await member.page.goto(pathname + search)
  await expect(member.page.getByTestId("unchecked-list")).toContainText(added, { timeout: 30_000 })
  await expect(member.page.getByTestId("unchecked-list")).toContainText(first)
  await member.page.goto("/tags")
  await expect(member.page.getByTestId("tag-list")).toContainText(tag)
})
