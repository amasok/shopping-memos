import { test, expect, type Page } from "@playwright/test"
import { E2E_ORIGIN } from "../ports"
import { loginWithOtp } from "./fixtures/auth-helpers"
import { trpcQuery } from "./fixtures/trpc-helpers"

/**
 * 暗号化の鍵の準備と解除（#299 の段階 2。tasks 2.6）
 *
 * CDP の仮想の認証器を、PRF あり・なしの 2 通りで使う。鍵は画面を読み込み直すと消えるので、
 * 開いているかは、読み込み直さずに移った設定画面で確かめる。
 * E2E_SCREENSHOT_DIR を指定すると、主な画面をスマホの幅で保存する
 */
test.use({ storageState: { cookies: [], origins: [] }, viewport: { width: 390, height: 844 } })

let seq = 0
function uniqueEmail(label: string) {
  seq += 1
  return `e2ee-${label}-${Date.now()}-${process.pid}-${seq}@e2e-test.local`
}

test.beforeEach(async ({ page }) => {
  seq += 1
  await page.setExtraHTTPHeaders({ "x-real-ip": `10.230.${process.pid % 250}.${(seq % 250) + 1}` })
  // 仮想の認証器は候補の要求にもすぐ答えるので、止めておく（passkey.spec.ts と同じ）
  await page.addInitScript(() => {
    if (typeof PublicKeyCredential === "function") {
      PublicKeyCredential.isConditionalMediationAvailable = async () => false
    }
  })
})

async function addVirtualAuthenticator(page: Page, hasPrf: boolean) {
  const client = await page.context().newCDPSession(page)
  await client.send("WebAuthn.enable")
  await client.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      ctap2Version: "ctap2_1",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
      hasPrf,
    },
  })
}

async function shot(page: Page, name: string) {
  const dir = process.env.E2E_SCREENSHOT_DIR
  if (dir) await page.screenshot({ path: `${dir}/${name}.png`, animations: "disabled" })
}

/** サーバーにある包みの種類 */
async function wrapKinds(page: Page): Promise<string[]> {
  const keySet = await trpcQuery<{ wraps: { kind: string }[] } | null>(page.request, "e2ee.getKeySet", undefined)
  return (keySet?.wraps ?? []).map((wrap) => wrap.kind).sort()
}

/** ログインし、勧めからパスキーを登録して、鍵の準備の画面まで進む */
async function loginAndRegisterPasskey(page: Page, email: string) {
  await loginWithOtp(page, email, { showKeySetup: true })
  await page.goto("/")
  await expect(page.getByTestId("passkey-prompt")).toBeVisible()
  await expect(page.getByTestId("key-setup")).toHaveCount(0)
  await page.getByTestId("passkey-prompt-register").click()
  await expect(page.getByTestId("key-setup-intro")).toBeVisible()
}

/** 復旧キーを控えて、最後の 4 文字を打つ */
async function noteRecoveryKey(page: Page): Promise<string> {
  await expect(page.getByTestId("e2ee-loss-warning")).toContainText("運営にも戻せません")
  await page.getByTestId("key-setup-start").click()
  const key = (await page.getByTestId("recovery-key").textContent()) ?? ""
  await shot(page, "02-recovery-key")
  await page.getByTestId("recovery-key-next").click()
  await page.getByTestId("recovery-key-end").fill("UUUU")
  await page.getByTestId("recovery-key-confirm").click()
  await expect(page.getByTestId("e2ee-error")).toHaveText("復旧キーの最後の 4 文字が違います")
  await shot(page, "03-confirm")
  await page.getByTestId("recovery-key-end").fill(key.replaceAll("-", "").slice(-4))
  await page.getByTestId("recovery-key-confirm").click()
  return key
}

async function logout(page: Page) {
  await page.goto("/settings")
  await page.getByTestId("logout-button").click()
  await page.locator("dialog").getByRole("button", { name: "ログアウト", exact: true }).click()
  await page.waitForURL(`${E2E_ORIGIN}/`)
  await expect
    .poll(async () => (await page.request.get(`${E2E_ORIGIN}/api/auth/get-session`).then((r) => r.json()))?.user ?? null)
    .toBeNull()
}

test("PRF のあるパスキーなら包みができ、次のパスキーのログインで鍵が開く", async ({ page }) => {
  await addVirtualAuthenticator(page, true)
  await loginAndRegisterPasskey(page, uniqueEmail("prf"))
  await shot(page, "01-intro")
  const recoveryKey = await noteRecoveryKey(page)

  // 登録で PRF の値が返らない認証器では、もう一度パスキーで確かめる
  const check = page.getByTestId("key-setup-passkey-check")
  const done = page.getByTestId("key-setup-done")
  await expect(check.or(done)).toBeVisible()
  if (await check.isVisible()) await check.click()
  await expect(done).toBeVisible()
  await shot(page, "05-done")
  expect(await wrapKinds(page)).toEqual(["account", "passkey", "recovery"])
  await page.getByTestId("key-setup-done-close").click()

  // 復旧キーは、端末の保存場所に残らない
  const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))
  expect(stored).not.toContain(recoveryKey)

  await logout(page)
  await page.goto("/login?callbackUrl=%2Fsettings")
  const verify = page.waitForRequest((r) => r.url().includes("/passkey/verify-authentication"))
  await page.getByTestId("passkey-login").click()
  const body = (await verify).postData() ?? ""
  expect(body).not.toContain("clientExtensionResults")
  expect(body).not.toContain("prf")
  await page.waitForURL(`${E2E_ORIGIN}/settings`)
  await expect(page.getByTestId("encryption-open-state")).toContainText("開いています")
  await expect(page.getByTestId("encryption-passkey")).toContainText("鍵を開ける")
  await page.getByTestId("encryption-section").scrollIntoViewIfNeeded()
  await shot(page, "06-settings-open")

  // 読み込み直すと鍵は消え、パスキーで開き直せる
  await page.reload()
  await expect(page.getByTestId("encryption-open-state")).toContainText("閉じています")
  await page.getByTestId("encryption-unlock").click()
  await shot(page, "07-unlock-passkey")
  await page.getByTestId("unlock-passkey").click()
  await expect(page.getByTestId("encryption-open-state")).toContainText("開いています")
})

test("PRF のないパスキーなら復旧キーの包みだけで、ログインの後に復旧キーを求める", async ({ page }) => {
  await addVirtualAuthenticator(page, false)
  await loginAndRegisterPasskey(page, uniqueEmail("no-prf"))
  const recoveryKey = await noteRecoveryKey(page)
  await shot(page, "04-passkey")
  await page.getByTestId("key-setup-passkey-check").click()
  await expect(page.getByTestId("e2ee-error")).toContainText("暗号化の鍵を開くのには使えません")
  await page.getByTestId("key-setup-passkey-skip").click()
  await expect(page.getByTestId("key-setup-done")).toBeVisible()
  expect(await wrapKinds(page)).toEqual(["account", "recovery"])
  await page.getByTestId("key-setup-done-close").click()

  await logout(page)
  await page.goto("/login")
  await page.getByTestId("passkey-login").click()
  await expect(page.getByTestId("key-unlock")).toBeVisible()
  await page.getByTestId("recovery-key-input").fill(recoveryKey.toLowerCase())
  await shot(page, "08-unlock-recovery")
  await page.getByTestId("unlock-recovery-submit").click()
  await expect(page.getByTestId("key-unlock")).toHaveCount(0)

  await page.goto("/settings")
  await expect(page.getByTestId("encryption-passkey")).toContainText("鍵を開けない")
  await page.getByTestId("encryption-section").scrollIntoViewIfNeeded()
  await shot(page, "09-settings-closed")
  await page.getByTestId("reset-details").click()
  await page.getByTestId("reset-open").click()
  await shot(page, "10-reset-request")
})

test("Esc を続けて押しても、閉じられない手順の画面は開いたままになる", async ({ page }) => {
  await loginWithOtp(page, uniqueEmail("esc"), { showKeySetup: true })
  await page.goto("/")
  await expect(page.getByTestId("key-setup-intro")).toBeVisible()
  await page.getByTestId("key-setup-start").click()
  await expect(page.getByTestId("recovery-key")).toBeVisible()
  for (let i = 0; i < 4; i++) await page.keyboard.press("Escape")
  await expect(page.getByTestId("key-setup-continue")).toBeVisible()
  await expect(page.getByTestId("key-setup")).toHaveAttribute("open", "")
  await page.getByTestId("key-setup-leave").click()
  await expect(page.getByTestId("key-setup")).toHaveCount(0)
  expect(await page.evaluate(() => document.body.style.overflow)).toBe("")
})

test("鍵の準備は「あとで」にでき、今までどおり使える", async ({ page }) => {
  await loginWithOtp(page, uniqueEmail("later"), { showKeySetup: true })
  await page.goto("/")
  await expect(page.getByTestId("key-setup-intro")).toBeVisible()
  await page.getByTestId("key-dialog-close").click()
  await expect(page.getByTestId("key-setup")).toHaveCount(0)
  await page.reload()
  await page.waitForLoadState("networkidle")
  await expect(page.getByTestId("key-setup")).toHaveCount(0)
  expect(await wrapKinds(page)).toEqual([])
})
