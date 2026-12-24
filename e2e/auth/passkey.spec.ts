import { test, expect, type CDPSession, type Page } from "@playwright/test"
import { E2E_ORIGIN } from "../ports"
import { e2eHeaders, waitForKeyOpened } from "./fixtures/db-helpers"
import { loginWithOtp } from "./fixtures/auth-helpers"
import { serverItems } from "./fixtures/trpc-helpers"
import { seedTable } from "../fixtures/test-helpers"
import { createItem } from "../fixtures/test-data"

/**
 * パスキー（#61 A5a 4.3。change 61-a5-passkey の specs と design の D9）
 *
 * CDP の仮想の認証器（WebAuthn.addVirtualAuthenticator）で、設定画面から登録 → 一覧 → 通知 → 削除 → 通知を流す。
 * 登録はログインの直後（10 分以内のセッション）に行う。パスキーのリクエストは、テストごとに別の x-real-ip を付ける
 * （IP ごとの rateLimit・登録の回数の上限に当たらないように）。
 * A5b（7.1）: ログイン画面のパスキーでのログイン・登録を勧めるボトムシート（登録と「あとで」）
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

type VirtualAuthenticator = { client: CDPSession; authenticatorId: string }

async function addVirtualAuthenticator(page: Page, { isUserVerified = true } = {}): Promise<VirtualAuthenticator> {
  const client = await page.context().newCDPSession(page)
  await client.send("WebAuthn.enable")
  const { authenticatorId } = await client.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified,
      automaticPresenceSimulation: true,
    },
  })
  return { client, authenticatorId }
}

type Notice = { kind: string; passkeyName?: string }

/** パスキーの通知（ログインのときの、暗号化の鍵の準備の通知は除く。#299） */
async function noticesOf(page: Page, email: string): Promise<Notice[]> {
  const res = await page.request.get(`${E2E_ORIGIN}/api/test/otp?email=${encodeURIComponent(email)}`, {
    headers: e2eHeaders(),
  })
  const { notices } = (await res.json()) as { notices: Notice[] }
  return notices.filter((notice) => notice.kind !== "e2ee-keys-created")
}

async function sessionEmail(page: Page): Promise<string | null> {
  const body = await page.request.get(`${E2E_ORIGIN}/api/auth/get-session`).then((r) => r.json())
  return body?.user?.email ?? null
}

test.beforeEach(async ({ page }) => {
  await useOwnIp(page)
})

/** 登録を勧めるボトムシートが出るのを待って「あとで」を押す */
async function dismissPrompt(page: Page) {
  await expect(page.getByTestId("passkey-prompt")).toBeVisible()
  await page.getByTestId("passkey-prompt-later").click()
  await expect(page.getByTestId("passkey-prompt")).toBeHidden()
}

/** ホームを開き、ボトムシートからパスキーを登録する */
async function registerFromPrompt(page: Page) {
  await page.goto("/")
  await expect(page.getByTestId("passkey-prompt")).toBeVisible()
  await page.getByTestId("passkey-prompt-register").click()
  await expect(page.getByTestId("passkey-prompt-registered")).toHaveText("パスキーを登録しました")
  await expect(page.getByTestId("passkey-prompt")).toBeHidden()
}

/**
 * 設定画面からログアウトする（ログアウトの後始末を通す）。設定画面にいれば読み込み直さない
 * （パスキーが 0 件の 10 分以内のセッションで読み込み直すと、登録を勧めるボトムシートが出るため）
 */
async function logout(page: Page) {
  if (new URL(page.url()).pathname !== "/settings") await page.goto("/settings")
  await page.getByTestId("logout-button").click()
  await page.locator("dialog").getByRole("button", { name: "ログアウト", exact: true }).click()
  await page.waitForURL(`${E2E_ORIGIN}/`)
  await expect.poll(() => sessionEmail(page)).toBeNull()
}

/**
 * このページでは Conditional UI（入力欄の候補）を使えないことにする。
 * 仮想の認証器（automaticPresenceSimulation）は、Conditional UI の要求にも候補を選ばずにすぐ答えるので、
 * そのままだとログイン画面を開いただけでログインして移動し、ボタンを押す前に画面が入れ替わる（CI で落ちた。速い環境ほど起きる）。
 * ボタンでのログインを確かめるテストでは、ログイン画面を開く前にこれを呼ぶ
 */
async function disableConditionalUI(page: Page) {
  await page.addInitScript(() => {
    if (typeof PublicKeyCredential === "function") {
      PublicKeyCredential.isConditionalMediationAvailable = async () => false
    }
  })
}

/** ログイン画面で「パスキーでログイン」を押す（Conditional UI は止めておく） */
async function signInWithPasskey(page: Page, path = "/login") {
  await disableConditionalUI(page)
  await page.goto(path)
  await page.getByTestId("passkey-login").click()
}

test("10 分以内にログインしたセッションならパスキーを登録でき、一覧に出て、追加と削除の通知が届く", async ({ page }) => {
  const email = uniqueEmail("register")
  await addVirtualAuthenticator(page)
  await loginWithOtp(page, email)

  await page.goto("/settings")
  await dismissPrompt(page)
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
  await dismissPrompt(page)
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
  await dismissPrompt(page)
  await page.getByTestId("add-passkey-button").click()
  await expect(page.getByTestId("passkey-notice")).toHaveText("パスキーの登録を中止しました")
  await expect(page.getByTestId("passkey-empty")).toBeVisible()
  expect(await noticesOf(page, email)).toEqual([])
})

// ---- A5b: ログイン画面とボトムシート ----

test("ボトムシートからパスキーを登録でき、ログアウトの後にパスキーでログインできる", async ({ page }) => {
  const email = uniqueEmail("signin")
  await addVirtualAuthenticator(page)
  await loginWithOtp(page, email)
  await registerFromPrompt(page)
  await expect.poll(async () => (await noticesOf(page, email)).map((n) => n.kind)).toEqual(["passkey-added"])

  await logout(page)
  await signInWithPasskey(page)
  await page.waitForURL(`${E2E_ORIGIN}/`)
  await expect.poll(() => sessionEmail(page)).toBe(email)
})

test("メールアドレスの入力欄はパスキーの候補を求め、候補からログインできる（Conditional UI）", async ({ page }) => {
  const email = uniqueEmail("autofill")
  await addVirtualAuthenticator(page)
  await loginWithOtp(page, email)
  await registerFromPrompt(page)
  await logout(page)

  // ボタンは押さない。仮想の認証器が Conditional UI の要求に答えると、戻り先に移動する
  await page.goto(`/login?callbackUrl=${encodeURIComponent("/groups")}`)
  await expect(page.getByTestId("login-email")).toHaveAttribute("autocomplete", "username webauthn")
  await page.waitForURL(`${E2E_ORIGIN}/groups`)
  await expect.poll(() => sessionEmail(page)).toBe(email)
})

test("パスキーでログインするとログインの前にいた画面に戻る", async ({ page }) => {
  const email = uniqueEmail("callback")
  await addVirtualAuthenticator(page)
  await loginWithOtp(page, email)
  await registerFromPrompt(page)
  await logout(page)

  await signInWithPasskey(page, `/login?callbackUrl=${encodeURIComponent("/groups")}`)
  await page.waitForURL(`${E2E_ORIGIN}/groups`)
  await expect.poll(() => sessionEmail(page)).toBe(email)
})

test("パスキーでログインするとゲストのデータが取り込まれる", async ({ page }) => {
  const email = uniqueEmail("merge")
  const name = `パスキーのゲスト-${Date.now().toString(36)}`
  await addVirtualAuthenticator(page)
  await loginWithOtp(page, email)
  await registerFromPrompt(page)
  await logout(page)

  // ゲストで商品を作る（ログアウトの後の空のゲストの DB に入れる）
  await expect
    .poll(() => page.evaluate(() => new Promise<boolean>((resolve) => {
      const req = indexedDB.open("ShoppingMemosDB")
      req.onupgradeneeded = () => req.transaction?.abort()
      req.onerror = () => resolve(false)
      req.onsuccess = () => {
        const ok = req.result.objectStoreNames.contains("tags")
        req.result.close()
        resolve(ok)
      }
    })).catch(() => false))
    .toBe(true)
  await seedTable(page, "items", [createItem({ name })])

  await signInWithPasskey(page)
  await page.waitForURL(`${E2E_ORIGIN}/`)
  await expect
    .poll(
      async () => {
        const items = await serverItems(page.request, null).catch(() => [])
        return items.filter((i) => i.name === name).length
      },
      { timeout: 30_000 }
    )
    .toBe(1)
  await expect(page.getByText(name)).toBeVisible()
})

test("削除したパスキーではログインできず、メールのコードではログインできる", async ({ page }) => {
  // 同じアドレスに 2 回コードを送るので、再送の間隔（60 秒）を待つ
  test.setTimeout(150_000)
  const email = uniqueEmail("deleted")
  await addVirtualAuthenticator(page)
  await loginWithOtp(page, email)
  await registerFromPrompt(page)

  await page.goto("/settings")
  await page.getByTestId("delete-passkey-button").click()
  await page.getByRole("button", { name: "削除する" }).click()
  await expect(page.getByTestId("passkey-empty")).toBeVisible()
  await logout(page)

  // 端末（仮想の認証器）にはパスキーが残っている
  await signInWithPasskey(page)
  await expect(page.getByTestId("login-error")).toHaveText(
    "このパスキーは使えません。メールのコードでログインしてください"
  )
  expect(await sessionEmail(page)).toBeNull()

  await loginWithOtp(page, email)
  expect(await sessionEmail(page)).toBe(email)
})

test("利用者の確認ができない認証器では、ブラウザがログインを断り、中止の案内が出る", async ({ page }) => {
  const email = uniqueEmail("no-uv-signin")
  const { client, authenticatorId } = await addVirtualAuthenticator(page)
  await loginWithOtp(page, email)
  await registerFromPrompt(page)
  await logout(page)

  await client.send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: false })
  await signInWithPasskey(page)
  await expect(page.getByTestId("login-error")).toHaveText(
    "パスキーでのログインを中止しました。メールでログインできます"
  )
  await expect(page.getByTestId("login-email")).toBeEditable()
  expect(await sessionEmail(page)).toBeNull()
})

test("あとでを押した端末では同じユーザーには勧めず、ほかのユーザーには勧める", async ({ page }) => {
  // 同じアドレスに 2 回コードを送るので、再送の間隔（60 秒）を待つ
  test.setTimeout(150_000)
  const userA = uniqueEmail("later-a")
  const userB = uniqueEmail("later-b")
  await addVirtualAuthenticator(page)

  await loginWithOtp(page, userA)
  await page.goto("/")
  await dismissPrompt(page)
  await logout(page)

  // ほかのユーザーの「あとで」は引き継がない
  await loginWithOtp(page, userB)
  await page.goto("/")
  await expect(page.getByTestId("passkey-prompt")).toBeVisible()
  await page.getByTestId("passkey-prompt-later").click()
  await logout(page)

  // 同じユーザーでもう一度ログインしても、勧めない
  const userId = await loginWithOtp(page, userA)
  await page.goto("/")
  // 鍵の解除は、パスキーを勧めないと決まってから始まる（PostLoginPrompts）。鍵が開いたら、もう勧めない
  await waitForKeyOpened(page, userId)
  await expect(page.getByTestId("passkey-prompt")).toHaveCount(0)
})

test("プラットフォームの認証器のない端末では勧めない", async ({ page }) => {
  // 仮想の認証器を足さない（ヘッドレスのブラウザにはプラットフォームの認証器がない）
  const email = uniqueEmail("no-platform")
  const userId = await loginWithOtp(page, email)
  await page.goto("/")
  const hasPlatform = await page.evaluate(
    async () =>
      typeof PublicKeyCredential === "function" &&
      (await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable())
  ).catch(() => false)
  test.skip(hasPlatform, "このブラウザにはプラットフォームの認証器がある")
  // 鍵の解除は、パスキーを勧めないと決まってから始まる（PostLoginPrompts）。鍵が開いたら、もう勧めない
  await waitForKeyOpened(page, userId)
  await expect(page.getByTestId("passkey-prompt")).toHaveCount(0)
})
