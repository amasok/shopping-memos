import { test, expect, type CDPSession, type Page } from "@playwright/test"
import { E2E_ORIGIN } from "../ports"
import { e2eHeaders } from "./fixtures/db-helpers"
import { loginWithOtp } from "./fixtures/auth-helpers"

/**
 * パスキー（#61 A5a 4.3。change 61-a5-passkey の specs と design の D9）
 *
 * CDP の仮想の認証器（WebAuthn.addVirtualAuthenticator）で、設定画面から登録 → 一覧 → 通知 → 削除 → 通知を流す。
 * 登録はログインの直後（10 分以内のセッション）に行う。パスキーのリクエストは、テストごとに別の x-real-ip を付ける
 * （IP ごとの rateLimit・登録の回数の上限に当たらないように）。ログイン画面のパスキーは A5b
 */
test.use({ storageState: { cookies: [], origins: [] } })

let seq = 0
function uniqueEmail(label: string) {
  seq += 1
  return `passkey-${label}-${Date.now()}-${process.pid}-${seq}@e2e-test.local`
}

async function useOwnIp(page: Page) {
  seq += 1
  await page.setExtraHTTPHeaders({ "x-real-ip": `10.220.${process.pid % 250}.${(seq % 250) + 1}` })
}

async function addVirtualAuthenticator(page: Page, { isUserVerified = true } = {}): Promise<CDPSession> {
  const client = await page.context().newCDPSession(page)
  await client.send("WebAuthn.enable")
  await client.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified,
      automaticPresenceSimulation: true,
    },
  })
  return client
}

type Notice = { kind: string; passkeyName?: string }

async function noticesOf(page: Page, email: string): Promise<Notice[]> {
  const res = await page.request.get(`${E2E_ORIGIN}/api/test/otp?email=${encodeURIComponent(email)}`, {
    headers: e2eHeaders(),
  })
  return (await res.json()).notices
}

async function sessionEmail(page: Page): Promise<string | null> {
  const body = await page.request.get(`${E2E_ORIGIN}/api/auth/get-session`).then((r) => r.json())
  return body?.user?.email ?? null
}

test.beforeEach(async ({ page }) => {
  await useOwnIp(page)
})

test("10 分以内にログインしたセッションならパスキーを登録でき、一覧に出て、追加と削除の通知が届く", async ({ page }) => {
  const email = uniqueEmail("register")
  await addVirtualAuthenticator(page)
  await loginWithOtp(page, email)

  await page.goto("/settings")
  await expect(page.getByTestId("passkey-section")).toBeVisible()
  await expect(page.getByTestId("passkey-empty")).toHaveText("パスキーはまだ登録されていません")

  await page.getByTestId("add-passkey-button").click()
  await expect(page.getByTestId("passkey-notice")).toHaveText("パスキーを登録しました")
  await expect(page.getByTestId("passkey-item")).toHaveCount(1)
  await expect.poll(async () => (await noticesOf(page, email)).map((n) => n.kind)).toEqual(["passkey-added"])

  // 削除（確認のダイアログの後）
  await page.getByTestId("delete-passkey-button").click()
  await expect(page.getByText(/このパスキーを削除しますか？/)).toBeVisible()
  await page.getByRole("button", { name: "削除する" }).click()
  await expect(page.getByTestId("passkey-empty")).toBeVisible()
  await expect
    .poll(async () => (await noticesOf(page, email)).map((n) => n.kind))
    .toEqual(["passkey-added", "passkey-removed"])
})

test("パスキーを全部消してもメールのコードでログインできる", async ({ page }) => {
  // 再送の間隔（60 秒）を待つので長めにする
  test.setTimeout(150_000)
  const email = uniqueEmail("delete-all")
  await addVirtualAuthenticator(page)
  await loginWithOtp(page, email)

  await page.goto("/settings")
  await page.getByTestId("add-passkey-button").click()
  await expect(page.getByTestId("passkey-item")).toHaveCount(1)
  await page.getByTestId("delete-passkey-button").click()
  await page.getByRole("button", { name: "削除する" }).click()
  await expect(page.getByTestId("passkey-empty")).toBeVisible()

  // ログアウトしてから、メールのコードでログインする
  await page.getByTestId("logout-button").click()
  await page.locator("dialog").getByRole("button", { name: "ログアウト", exact: true }).click()
  await page.waitForURL(`${E2E_ORIGIN}/`)
  await expect.poll(() => sessionEmail(page)).toBeNull()
  await loginWithOtp(page, email)
  expect(await sessionEmail(page)).toBe(email)
})

test("利用者の確認のない認証器では、ブラウザが登録を断り、パスキーは増えない", async ({ page }) => {
  const email = uniqueEmail("no-uv")
  await addVirtualAuthenticator(page, { isUserVerified: false })
  await loginWithOtp(page, email)

  await page.goto("/settings")
  await page.getByTestId("add-passkey-button").click()
  await expect(page.getByTestId("passkey-notice")).toHaveText("パスキーの登録を中止しました")
  await expect(page.getByTestId("passkey-empty")).toBeVisible()
  expect(await noticesOf(page, email)).toEqual([])
})
