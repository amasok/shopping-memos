import { chromium, expect, test as base, type BrowserContext, type Page } from "@playwright/test"
import { E2E_ORIGIN } from "../ports"
import { loginWithOtp } from "./fixtures/auth-helpers"

/**
 * ほかのページが止まっていて、端末の DB を開けない・同期のロックを取れないとき（#354）
 *
 * 止まったページは、メインスレッドを for(;;) で止めて作る（CDP の frozen では、IndexedDB の接続が残る状態にならない）。
 * 止めたページは別のプロセスにならないと、見ているページまで止まるので、専用のブラウザを起動して 2 つのページを開く
 */
const test = base.extend<{ context: BrowserContext }>({
  context: async ({}, provide, testInfo) => {
    const context = await chromium.launchPersistentContext(testInfo.outputPath("profile"), {
      baseURL: E2E_ORIGIN,
      viewport: { width: 390, height: 844 },
    })
    await provide(context)
    await context.close()
  },
})

// 同じアドレスでの再ログインは、コードの再送の間隔（60 秒）を待つ
test.setTimeout(170_000)

const NOTICE = "データを読み込めません。ほかのタブとホーム画面のアプリを全部閉じて、開き直してください。"
const LOGOUT_ERROR = "ログアウトできませんでした。ほかのタブとホーム画面のアプリを全部閉じて、開き直してください"
/** 案内が出るまで: 同期を始めるまでの待ち（10 秒）と、画面の読み込み */
const NOTICE_TIMEOUT = 30_000
/** アプリの画面ではない、同じオリジンのページ（DB もロックも、アプリが触らない） */
const PLAIN_PAGE = "/manifest.webmanifest"

const newEmail = (label: string) => `stuck-${label}-${Date.now()}@e2e-test.local`
const notice = (page: Page) => page.getByTestId("db-blocked-notice")
const skeleton = (page: Page) => page.getByRole("status", { name: "読み込み中" })
const spinner = (page: Page) => page.getByTestId("sync-refresh-button").locator(".animate-spin")

async function expectNotice(page: Page) {
  await expect(notice(page)).toHaveText(NOTICE, { timeout: NOTICE_TIMEOUT })
  await expect(skeleton(page)).toHaveCount(0)
}

/** 一覧（商品がないので空の表示）が出て、同期が終わっている */
async function expectSyncedHome(page: Page) {
  await expect(page.getByTestId("home-empty-state")).toBeVisible({ timeout: NOTICE_TIMEOUT })
  await expect(page.getByTestId("sync-refresh-button")).toBeEnabled({ timeout: NOTICE_TIMEOUT })
  await expect(notice(page)).toHaveCount(0)
}

/** 応答しないページにする。evaluate が返ってから止める */
async function stall(page: Page) {
  await page.evaluate(() => {
    setTimeout(() => {
      for (;;);
    }, 0)
  })
}

/** 止まったページは閉じ終わりを返さないことがあるので、待たない（閉じたことは、見ているページの変化で確かめる） */
function closeStalled(page: Page) {
  void page.close().catch(() => {})
}

/** 設定画面からログアウトし、ゲストの表示に戻るまで待つ */
async function logout(page: Page) {
  await page.goto("/settings")
  await page.getByTestId("logout-button").click()
  await page.locator("dialog[open]").getByRole("button", { name: "ログアウト", exact: true }).click()
  await page.waitForURL((url) => url.pathname === "/", { timeout: NOTICE_TIMEOUT })
  await expect.poll(() => page.evaluate(() => localStorage.getItem("lastKnownUser"))).toBeNull()
}

/** 別のページで、同期のロックを取って持ち続ける */
async function holdSyncLock(context: BrowserContext, userId: string): Promise<Page> {
  const holder = await context.newPage()
  await holder.goto(PLAIN_PAGE)
  await holder.evaluate(
    (name) =>
      new Promise<void>((resolve) => {
        void navigator.locks.request(name, () => {
          resolve()
          return new Promise(() => {})
        })
      }),
    `shopping-memos-sync-${userId}`
  )
  return holder
}

test("応答しないページがあるまま再ログインすると案内が出る", async ({ context }) => {
  const page = context.pages()[0]
  const email = newEmail("c2")
  await loginWithOtp(page, email)
  await page.goto("/")
  await expectSyncedHome(page)

  const other = await context.newPage()
  await other.goto("/")
  await expectSyncedHome(other)
  await stall(other)

  await page.bringToFront()
  await logout(page)
  await loginWithOtp(page, email, { showKeySetup: true })
  await page.goto("/")
  await expectNotice(page)

  // ログアウトは、端末の DB を確かめられないので止まり、ボタンの下に理由が出る
  await page.goto("/settings")
  await page.getByTestId("logout-button").click()
  await expect(page.getByTestId("logout-error")).toHaveText(LOGOUT_ERROR, { timeout: NOTICE_TIMEOUT })
  await expect(page.getByTestId("logout-button")).toBeEnabled()

  await page.goto("/")
  await expectNotice(page)
  closeStalled(other)
  await expect(notice(page)).toHaveCount(0, { timeout: NOTICE_TIMEOUT })
  await expectSyncedHome(page)
})

test("古い版の接続が残っていると読み込み直しても案内が出る", async ({ context }) => {
  const page = context.pages()[0]
  const userId = await loginWithOtp(page, newEmail("v"))
  const old = await context.newPage()
  await old.goto(PLAIN_PAGE)
  // versionchange に応じない、古い版（Dexie の版 11 = 110）の接続
  await old.evaluate(
    (name) =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open(name, 110)
        request.onupgradeneeded = () => request.result.createObjectStore("meta", { keyPath: "key" })
        request.onerror = () => reject(request.error)
        request.onsuccess = () => {
          Object.assign(window, { heldConnection: request.result })
          resolve()
        }
      }),
    `ShoppingMemosDB-u-${userId}`
  )

  await page.goto("/")
  await expectNotice(page)
  await page.reload()
  await expectNotice(page)

  await old.close()
  await expect(notice(page)).toHaveCount(0, { timeout: NOTICE_TIMEOUT })
})

test("初回の同期の前にロックを取れないと案内が出る", async ({ context }) => {
  const page = context.pages()[0]
  const userId = await loginWithOtp(page, newEmail("a2"))
  const holder = await holdSyncLock(context, userId)

  await page.goto("/")
  await expectNotice(page)
  await expect(spinner(page)).toHaveCount(0)

  await holder.close()
  await page.reload()
  await expectSyncedHome(page)
})

test("初回の同期の前にロックを取れなくても、ログアウトがゲストの表示まで進む", async ({ context }) => {
  const page = context.pages()[0]
  const userId = await loginWithOtp(page, newEmail("a2-logout"))
  await holdSyncLock(context, userId)
  await page.goto("/")
  await expectNotice(page)

  await logout(page)
  await page.goto("/settings")
  await expect(page.getByTestId("login-button")).toBeVisible()
  // DB は消さずに残し、次の起動に回す（ロックを持たれている間は、起動し直しても消さない）
  const left = await page.evaluate(async () => ({
    pending: JSON.parse(localStorage.getItem("pendingUserDbDeletion") ?? "[]"),
    databases: (await indexedDB.databases()).map((d) => d.name),
  }))
  expect(left.pending).toEqual([userId])
  expect(left.databases).toContain(`ShoppingMemosDB-u-${userId}`)
})
