import type { Page } from "@playwright/test"
import { test, expect } from "./fixtures/test"
import { getUser, skipDataMerge } from "./fixtures/db-helpers"
import { USER_A_EMAIL } from "./fixtures/auth-helpers"

/**
 * 書き込みに失敗したときの知らせ（#259。openspec の ui-feedback）
 *
 * ログイン中に商品の作成が失敗したとき、トーストが出てシートと入力が残ることを確かめる。
 * ログイン中もローカルファースト（#62）なので、商品の作成はユーザー DB への書き込みになる
 * （通信のエラーでは失敗しない）。IndexedDB の書き込み（IDBObjectStore の add・put）を失敗させて再現する
 */

/** IndexedDB への書き込みを失敗させる（restore で戻す） */
async function breakIndexedDbWrites(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __idbOriginal?: { add: unknown; put: unknown } }
    const proto = IDBObjectStore.prototype
    w.__idbOriginal = { add: proto.add, put: proto.put }
    const fail = () => {
      throw new DOMException("E2E: 書き込みを失敗させる", "QuotaExceededError")
    }
    proto.add = fail as typeof proto.add
    proto.put = fail as typeof proto.put
  })
}

async function restoreIndexedDbWrites(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __idbOriginal?: { add: IDBObjectStore["add"]; put: IDBObjectStore["put"] } }
    if (!w.__idbOriginal) return
    IDBObjectStore.prototype.add = w.__idbOriginal.add
    IDBObjectStore.prototype.put = w.__idbOriginal.put
  })
}

let userA: { id: string }

/** 個人モード（グループを選んでいない）で、DataMerge をスキップして開く */
async function openPersonal(page: Page, userId: string) {
  await page.goto("/")
  await skipDataMerge(page, userId)
  await page.evaluate(() => localStorage.setItem("selectedGroupId", "undefined"))
  await page.goto("/")
}

test.describe("書き込みの失敗の知らせ（ログイン中）", () => {
  test.beforeAll(async () => {
    userA = await getUser(USER_A_EMAIL)
  })

  test("商品の追加に失敗するとトーストが出て、シートは開いたままで入力が残る", async ({ page }) => {
    const name = `失敗する商品-${Date.now().toString(36)}`
    await openPersonal(page, userA.id)

    // 一覧が出て（ユーザー DB の初回の同期が終わって）から、書き込みを失敗させる
    await expect(page.getByTestId("item-list").or(page.getByTestId("home-empty-state"))).toBeVisible({ timeout: 15000 })
    await breakIndexedDbWrites(page)

    await page.getByTestId("fab-add-item").click()
    await page.getByTestId("bottom-sheet").waitFor({ state: "visible" })
    await page.getByTestId("item-name-input").fill(name)
    await page.getByTestId("item-memo-input").fill("メモ")
    await page.getByTestId("item-add-close").click()

    const toast = page.getByRole("alert").filter({ hasText: "保存できませんでした" })
    await expect(toast).toBeVisible({ timeout: 15000 })
    await expect(toast).toHaveText(/保存できませんでした。もう一度お試しください/)
    await expect(page.getByTestId("bottom-sheet")).toBeVisible()
    await expect(page.getByTestId("item-name-input")).toHaveValue(name)
    await expect(page.getByTestId("item-memo-input")).toHaveValue("メモ")
    await expect(page.getByTestId("item-add-close")).toBeEnabled()

    // 書き込めるようになれば、同じ入力のまま押し直して保存できる
    await restoreIndexedDbWrites(page)
    await page.getByTestId("item-add-close").click()
    await expect(page.getByTestId("item-list")).toContainText(name, { timeout: 15000 })
  })
})
