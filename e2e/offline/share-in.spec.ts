import type { Page } from "@playwright/test"
import { expect, test } from "../fixtures/offline-browser"

/**
 * ほかのアプリの「共有」を受ける（#493。openspec の share-in）。
 * OS の共有は動かせないので、同じ形の POST（/share への画面の移動）をページのフォームで送る
 */
async function waitForControl(page: Page) {
  await page.goto("/")
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.reload()
  await page.waitForFunction(() => !!navigator.serviceWorker.controller)
}

async function share(page: Page, text: string) {
  await page.evaluate((value) => {
    const form = Object.assign(document.createElement("form"), { method: "POST", action: "/share" })
    const field = Object.assign(document.createElement("textarea"), { name: "text", value })
    form.append(field)
    document.body.append(form)
    form.submit()
  }, text)
}

/** 端末に残るもの（Cache Storage・IndexedDB・localStorage・sessionStorage・履歴の状態）を 1 つの文字列にする */
const storedText = (page: Page) =>
  page.evaluate(async () => {
    const found: string[] = [JSON.stringify(localStorage), JSON.stringify(sessionStorage), JSON.stringify(history.state)]
    for (const name of await caches.keys()) {
      const cache = await caches.open(name)
      for (const request of await cache.keys()) {
        found.push(request.url, (await (await cache.match(request))?.text()) ?? "")
      }
    }
    for (const { name } of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open(name!)
        open.onsuccess = () => resolve(open.result)
        open.onerror = () => reject(open.error)
      })
      for (const store of db.objectStoreNames) {
        found.push(
          await new Promise<string>((resolve, reject) => {
            const all = db.transaction(store, "readonly").objectStore(store).getAll()
            all.onsuccess = () => resolve(JSON.stringify(all.result))
            all.onerror = () => reject(all.error)
          })
        )
      }
      db.close()
    }
    return found.join("\n")
  })

test("オフラインで共有した文が並び、URL にも保存場所にも残らず、追加するとリストに入る", async ({ page, context }) => {
  await waitForControl(page)
  await context.setOffline(true)
  await share(page, "ひみつの牛乳\nひみつの卵")

  await expect(page.getByTestId("paste-row")).toHaveText(["ひみつの牛乳", "ひみつの卵"])
  await expect(page.getByTestId("paste-shared-notice")).toBeVisible()
  await expect(page).toHaveURL(/\/lists\/paste$/)
  const stored = await storedText(page)
  // 調べる道具が中身を読めていること（初期のタグ）と、共有した文がないこと
  expect(stored).toContain("/lists/paste")
  expect(stored).not.toContain("ひみつの")

  // 「追加」を押して、初めて端末の DB に入る
  await page.getByTestId("paste-submit").click()
  await expect(page).toHaveURL(/\/lists\/detail\?id=/)
  await expect(page.getByTestId("unchecked-section")).toContainText("ひみつの卵")
  expect(await storedText(page)).toContain("ひみつの牛乳")
})

test("受け取った文は 1 回だけ渡す（読み込み直しでは出ず、一覧から開いた画面は取らない）", async ({ page }) => {
  await waitForControl(page)
  await share(page, "牛乳")
  await expect(page.getByTestId("paste-row")).toHaveText(["牛乳"])
  await page.reload()
  await expect(page.getByTestId("paste-text")).toHaveValue("")
  await page.goto("/lists/paste?from=share")
  await expect(page.getByText("共有された文を受け取れませんでした")).toBeVisible()
})

test("本文を読み取れない共有でも、サーバーへ流さずに画面へ移す", async ({ page, context }) => {
  await waitForControl(page)
  await context.setOffline(true)
  await page.evaluate(() => {
    // text/plain の本文は、フォームとして読み取れない
    const form = Object.assign(document.createElement("form"), { method: "POST", action: "/share", enctype: "text/plain" })
    form.append(Object.assign(document.createElement("input"), { name: "text", value: "牛乳" }))
    document.body.append(form)
    form.submit()
  })
  await expect(page.getByText("共有された文を受け取れませんでした")).toBeVisible()
  await expect(page).toHaveURL(/\/lists\/paste$/)
})

test("オフラインでも、まとめて追加を直に開いて、貼り付けた行を追加できる", async ({ page, context }) => {
  await waitForControl(page)
  await context.setOffline(true)
  await page.goto("/lists/paste")
  await page.getByTestId("paste-text").fill("牛乳\n卵")
  await page.getByTestId("paste-parse").click()
  await page.getByTestId("paste-submit").click()
  await expect(page).toHaveURL(/\/lists\/detail\?id=/)
  await expect(page.getByTestId("unchecked-section")).toContainText("牛乳")
  await expect(page.getByTestId("unchecked-section")).toContainText("卵")
})
