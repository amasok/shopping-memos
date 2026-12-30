import type { Page } from "@playwright/test"
import { test, expect } from "./fixtures/test"
import { seedItems, getUser, skipDataMerge, testUUID } from "./fixtures/db-helpers"
import { USER_A_EMAIL } from "./fixtures/auth-helpers"

/**
 * Preview で手で確かめていた項目の自動化（ログイン中のサーバーモード）
 *
 *  3  ログイン中も「追加して続ける」で入力が消えない
 *  4  リストを作り、チェックして「買い物終了」で履歴に残る
 *  5  履歴の「元に戻す」と「削除」
 *
 * グループの項目は、e2e/group-e2ee/ で確かめる（リストは group-shared-list.spec.ts）
 *
 * ほかのテストのデータと混ざらないよう、名前は毎回ユニークにする
 */

const suffix = Date.now().toString(36)
const name = (label: string) => `${label}-${suffix}`

let userA: { id: string }

/** 個人モード（グループを選んでいない）で、DataMerge をスキップして開く */
async function openPersonal(page: Page, userId: string) {
  await page.goto("/")
  await skipDataMerge(page, userId)
  await page.evaluate(() => localStorage.setItem("selectedGroupId", "undefined"))
  await page.goto("/")
}

/** 名前を指定して、既存のアイテムを選んでリストを作り、リスト詳細（/lists/detail?id=）に遷移する */
async function createListFrom(page: Page, itemNames: string[]) {
  await page.goto("/lists/new")
  await page.getByTestId("existing-items-list").waitFor({ state: "visible", timeout: 15000 })
  for (const n of itemNames) {
    await page.getByTestId("existing-items-list").locator("label").filter({ hasText: n }).click()
  }
  await page.getByTestId("item-selector-submit").click()
  await expect(page).toHaveURL(/\/lists\/detail\?id=/, { timeout: 15000 })
  await page.getByTestId("unchecked-section").waitFor({ state: "visible", timeout: 15000 })
}

/** 全アイテムをチェックして「買い物終了」し、履歴（/history）に遷移する */
async function checkAllAndComplete(page: Page) {
  const labels = page.getByTestId("unchecked-list").locator("label")
  const count = await labels.count()
  for (let i = 0; i < count; i++) {
    await labels.first().click()
    await expect(page.getByTestId("unchecked-list").locator("label")).toHaveCount(count - i - 1)
  }
  await page.getByTestId("complete-button").click()
  await expect(page).toHaveURL(/\/history/, { timeout: 15000 })
}

test.describe("Preview 確認項目（ログイン中）", () => {
  test.describe.configure({ mode: "serial" })

  test.beforeAll(async () => {
    userA = await getUser(USER_A_EMAIL)
  })

  test("#3: ログイン中も「追加して続ける」で入力が消えず、連続で追加できる", async ({ page }) => {
    const names = [name("続1"), name("続2"), name("続3")]
    await openPersonal(page, userA.id)

    await page.getByTestId("fab-add-item").click()
    await page.getByTestId("bottom-sheet").waitFor({ state: "visible" })
    for (let i = 0; i < names.length; i++) {
      await page.getByTestId("item-name-input").fill(names[i])
      if (i < names.length - 1) {
        await page.getByTestId("item-add-continue").click()
        // 保存が終わってフォームがリセットされる（次の入力が消えないよう、リセットを待ってから入力する）
        await expect(page.getByTestId("item-name-input")).toHaveValue("")
      } else {
        await page.getByTestId("item-add-close").click()
      }
    }
    await expect(page.getByTestId("bottom-sheet")).toBeHidden()

    for (const n of names) {
      await expect(page.getByTestId("item-list")).toContainText(n)
    }
  })

  test("#4: リストを作り、チェックして「買い物終了」すると履歴に残る", async ({ page }) => {
    const names = [name("買い物1"), name("買い物2")]
    await seedItems({ userId: userA.id, items: names.map((n) => ({ id: testUUID(), name: n })) })
    await openPersonal(page, userA.id)
    await createListFrom(page, names)
    // 履歴の id はリストの id。ほかのテストの履歴と区別するため、控える
    const listId = new URL(page.url()).searchParams.get("id")!

    await checkAllAndComplete(page)

    const record = page.getByTestId(`history-item-${listId}`)
    await expect(record).toContainText("2点")
    await record.locator("button").first().click()
    for (const n of names) {
      await expect(record).toContainText(n)
    }
  })

  test("#5: 履歴の「リストに戻す」で、リストが戻り、アイテムが見える", async ({ page }) => {
    const names = [name("戻す1")]
    await seedItems({ userId: userA.id, items: names.map((n) => ({ id: testUUID(), name: n })) })
    await openPersonal(page, userA.id)
    await createListFrom(page, names)
    // 他のテストが作ったリストと区別するため、このリストの ID を控える
    const listId = new URL(page.url()).searchParams.get("id")!
    await checkAllAndComplete(page)

    const record = page.getByTestId(`history-item-${listId}`)
    await record.locator("button").first().click()
    await record.locator("button", { hasText: "リストに戻す" }).click()

    await expect(page).toHaveURL(/\/lists/, { timeout: 15000 })
    // 戻したリストが一覧にあり、開くとアイテムが入っている
    await page.getByTestId(`list-item-${listId}`).click()
    await expect(page).toHaveURL(new RegExp(`/lists/detail\\?id=${listId}`))
    await expect(page.getByText(names[0])).toBeVisible()
  })

  test("#5: 履歴の「削除」で、その履歴だけが消える", async ({ page }) => {
    const names = [name("削除1")]
    await seedItems({ userId: userA.id, items: names.map((n) => ({ id: testUUID(), name: n })) })
    await openPersonal(page, userA.id)
    await createListFrom(page, names)
    const listId = new URL(page.url()).searchParams.get("id")!
    await checkAllAndComplete(page)

    const record = page.getByTestId(`history-item-${listId}`)
    await expect(record).toBeVisible()
    await record.locator("button").first().click()
    await record.locator("[data-testid^='history-delete-']").click()
    await page.getByTestId("history-delete-confirm").click()

    await expect(page.getByTestId(`history-item-${listId}`)).toHaveCount(0)
  })
})
