import type { Page } from "@playwright/test"
import { test, expect } from "../fixtures/offline-browser"
import { E2E_OFFLINE_ORIGIN } from "../ports"
import { loginWithOtp } from "../auth/fixtures/auth-helpers"
import { waitForFirstSync, waitForKeyOpened } from "../auth/fixtures/db-helpers"
import { waitForBottomSheet } from "../fixtures/test-helpers"

/**
 * ログイン中のオフライン（#62 O9。tasks 3.5）。
 * 同じアドレスへのコードの再送は 60 秒に 1 回なので、ログインは 1 回にして 1 つのテストの中で段階を踏む
 */
const EMAIL = "user-local-first@e2e-test.local"

async function addItem(page: Page, name: string) {
  await page.locator("[data-testid='fab-add-item']").click()
  await waitForBottomSheet(page)
  await page.locator("[data-testid='item-name-input']").fill(name)
  await page.locator("[data-testid='item-add-close']").click()
  await expect(page.locator("[data-testid='bottom-sheet']")).toBeHidden()
  await expect(page.locator("[data-testid='item-list']")).toContainText(name)
}

/**
 * ユーザー DB（ShoppingMemosDB-u-*）の送信待ち（syncQueue）が空になるまで待つ。
 * 「未同期」の表示は送っている間に一度消えることがあるので、送り終えたことはキューで確かめる
 */
async function expectQueueDrained(page: Page) {
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          let total = 0
          for (const { name } of await indexedDB.databases()) {
            if (!name?.startsWith("ShoppingMemosDB-u-")) continue
            const db = await new Promise<IDBDatabase>((resolve, reject) => {
              const open = indexedDB.open(name)
              open.onsuccess = () => resolve(open.result)
              open.onerror = () => reject(open.error)
            })
            try {
              if (!db.objectStoreNames.contains("syncQueue")) continue
              total += await new Promise<number>((resolve, reject) => {
                const req = db.transaction("syncQueue", "readonly").objectStore("syncQueue").count()
                req.onsuccess = () => resolve(req.result)
                req.onerror = () => reject(req.error)
              })
            } finally {
              db.close()
            }
          }
          return total
        })
          // オンラインに戻ったときに画面が読み直されることがある（読み直しの途中は数え直す）
          .catch(() => -1),
      { timeout: 30_000, message: "送信待ちが空にならない" }
    )
    .toBe(0)
}

test("ローカルファーストでログイン中にオフラインになっても使え、戻ると送られる", async ({ page, context }) => {
  test.setTimeout(180_000)
  const suffix = Date.now().toString(36)
  const online = `E2E オンライン牛乳 ${suffix}`
  const offline = `E2E オフライン卵 ${suffix}`
  const unsent = `E2E 未送信パン ${suffix}`

  await test.step("ログインして merge と SW の制御を待つ", async () => {
    const userId = await loginWithOtp(page, EMAIL, { origin: E2E_OFFLINE_ORIGIN })
    await page.goto("/")
    await expect
      .poll(
        () =>
          page
            .evaluate(() => Object.keys(localStorage).some((k) => k.startsWith("data-merge-completed-")))
            .catch(() => false),
        { timeout: 30_000, message: "merge が終わらない" }
      )
      .toBe(true)
    await page.evaluate(() => navigator.serviceWorker.ready)
    await page.reload()
    await page.waitForFunction(() => !!navigator.serviceWorker.controller)
    await waitForKeyOpened(page, userId)
    await waitForFirstSync(page, userId)
  })

  await test.step("オンラインで追加すると送られて未同期が消える", async () => {
    await addItem(page, online)
    await expectQueueDrained(page)
    await expect(page.getByText(/未同期/)).toHaveCount(0, { timeout: 30_000 })
  })

  await test.step("オフラインで開き直しても自分のデータが見えてバナーが出る", async () => {
    await context.setOffline(true)
    await page.reload()
    await expect(page).not.toHaveURL(/~offline|\/login/)
    await expect(page.locator("[data-testid='item-list']")).toContainText(online)
    await expect(page.getByTestId("connection-banner")).toHaveText("オフライン — 変更はこの端末に保存されます")
  })

  await test.step("オフラインで追加すると未同期になる", async () => {
    await addItem(page, offline)
    await expect(page.getByTestId("sync-status")).toHaveText("未同期 1")
  })

  await test.step("オフラインではグループの作成が押せない", async () => {
    await page.goto("/groups")
    await expect(page.getByTestId("group-create-button")).toBeDisabled()
    await page.goto("/")
    await expect(page.locator("[data-testid='item-list']")).toContainText(offline)
  })

  await test.step("オフラインで開き直したお知らせの画面は、読めないと出す（#376）", async () => {
    await page.goto("/notifications")
    await expect(page).not.toHaveURL(/~offline/)
    await expect(page.getByText("オフラインでは、お知らせを読めません")).toBeVisible()
    await page.goto("/")
    await expect(page.locator("[data-testid='item-list']")).toContainText(offline)
  })

  await test.step("オンラインに戻すと送られて未同期が消え、バナーも消える", async () => {
    await context.setOffline(false)
    await expectQueueDrained(page)
    await expect(page.getByText(/未同期/)).toHaveCount(0, { timeout: 30_000 })
    await expect(page.getByTestId("connection-banner")).toHaveCount(0)
  })

  await test.step("未送信の変更があるときのログアウトは件数を示して確かめる", async () => {
    // サーバーが受け付けない（tRPC の 503。オフラインとはみなさない）状態にして、変更を未送信のまま残す。
    // 本文は tRPC のエラーの形にする（JSON でない本文は、同期エンジンが HTTP の状態を読めず、届かなかったとみなす）
    await page.route(
      (url) => url.pathname.includes("sync.push"),
      (route) =>
        route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify([
            {
              error: {
                json: {
                  message: "unavailable",
                  code: -32603,
                  data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 503, path: "sync.push" },
                },
              },
            },
          ]),
        })
    )
    await addItem(page, unsent)
    await expect(page.getByTestId("sync-status")).toHaveText("未同期 1", { timeout: 15_000 })

    await page.goto("/settings")
    await page.getByTestId("logout-button").click()
    const dialog = page.getByTestId("logout-unsent-dialog")
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText("送っていない変更があります")
    await expect(dialog).toContainText("送っていない変更が 1 件あります。ログアウトすると失われます。")
    await expect(dialog.getByRole("button", { name: "同期してからログアウト" })).toBeVisible()
    await expect(dialog.getByRole("button", { name: "破棄してログアウト" })).toBeVisible()

    await dialog.getByRole("button", { name: "キャンセル" }).click()
    await expect(dialog).toHaveCount(0)
    await expect(page.getByTestId("logout-button")).toBeVisible()
  })
})
