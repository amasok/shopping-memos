import { test, expect, type Page } from "@playwright/test"
import { E2E_ORIGIN } from "../ports"
import { seedTable } from "../fixtures/test-helpers"
import { createItem } from "../fixtures/test-data"
import { loginWithOtp } from "./fixtures/auth-helpers"
import { ageKeyReset, seedItems } from "./fixtures/db-helpers"
import { waitForEncryption } from "./fixtures/e2ee-helpers"
import { syncPush, trpcQuery } from "./fixtures/trpc-helpers"

/**
 * 暗号化の鍵の準備と解除（#299 の段階 2。tasks 2.6）
 *
 * CDP の仮想の認証器を、PRF あり・なしの 2 通りで使う。鍵は端末の DB に残る（段階 3 の 3.1）。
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

/** 端末に置いた鍵の、最後に使った時刻を minutes 分だけ前にずらし、置かれた形を返す */
async function changeStoredKey(page: Page, minutes: number) {
  return page.evaluate(async (minutes) => {
    const done = <T,>(request: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
    const name = (await indexedDB.databases()).find((db) => db.name?.startsWith("ShoppingMemosDB-u-"))?.name
    if (!name) throw new Error("no user DB")
    const db = await done(indexedDB.open(name))
    try {
      const store = () => db.transaction("keyStore", "readwrite").objectStore("keyStore")
      const key = await done(store().get("key"))
      if (minutes > 0) await done(store().put({ ...key, lastUsedAt: key.lastUsedAt - minutes * 60_000 }))
      const exportable = await crypto.subtle.exportKey("raw", key.dataKey).then(
        () => true,
        () => false
      )
      return { method: key.method, exportable, hasAccountKey: "accountKey" in key }
    } finally {
      db.close()
    }
  }, minutes)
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

  await expect(page.getByTestId("encryption-device-protection")).toContainText("最後に使ってから 24 時間が過ぎた後に")

  // 読み込み直しても開いたまま。端末に置いた鍵は取り出せず、アカウントの鍵は置かない
  await page.reload()
  await expect(page.getByTestId("encryption-open-state")).toContainText("開いています")
  expect(await changeStoredKey(page, 0)).toEqual({ method: "prf", exportable: false, hasAccountKey: false })

  // 最後に使ってから 24 時間を過ぎると閉じ、パスキーで開き直せる
  await changeStoredKey(page, 24 * 60 + 1)
  await page.reload()
  await expect(page.getByTestId("encryption-open-state")).toContainText("閉じています")
  await page.getByTestId("encryption-section").scrollIntoViewIfNeeded()
  await shot(page, "11-settings-expired")
  await page.getByTestId("encryption-unlock").click()
  await shot(page, "07-unlock-passkey")
  await page.getByTestId("unlock-passkey").click()
  await expect(page.getByTestId("encryption-open-state")).toContainText("開いています")

  // データの暗号化が始まった利用者は、期限が切れたら、開くまで閉じられない画面で解除を求める
  await waitForEncryption(page.request)
  await changeStoredKey(page, 24 * 60 + 1)
  await page.goto("/")
  await expect(page.getByTestId("key-unlock")).toBeVisible()
  await expect(page.getByTestId("key-dialog-close")).toHaveCount(0)
  await shot(page, "14-unlock-required")
  await page.getByTestId("unlock-to-settings").click()
  await page.waitForURL(`${E2E_ORIGIN}/settings`)
  await expect(page.getByTestId("key-unlock")).toHaveCount(0)
  await page.goto("/")
  await page.getByTestId("unlock-passkey").click()
  await expect(page.getByTestId("key-unlock")).toHaveCount(0)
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
  // この端末のパスキーで開けるかを 1 回確かめ、開けなければ、鍵を置いたままにする
  await expect(page.getByTestId("unlock-offer")).toBeVisible()
  await shot(page, "12-unlock-offer")
  await page.getByTestId("unlock-offer-passkey").click()
  await expect(page.getByTestId("e2ee-error")).toContainText("暗号化の鍵を開くのには使えません")
  await page.getByTestId("unlock-offer-skip").click()
  await expect(page.getByTestId("key-unlock")).toHaveCount(0)

  // 48 時間たっても開いたまま
  await changeStoredKey(page, 48 * 60)
  await page.goto("/settings")
  await expect(page.getByTestId("encryption-open-state")).toContainText("開いています")
  await expect(page.getByTestId("encryption-device-protection")).toContainText(
    "この端末では、端末の中のデータは暗号化されません"
  )
  await expect(page.getByTestId("encryption-passkey")).toContainText("鍵を開けない")
  await page.getByTestId("encryption-section").scrollIntoViewIfNeeded()
  await shot(page, "09-settings-persistent")
  await page.getByTestId("encryption-recreate-recovery").click()
  await shot(page, "13-continue-with-device-key")
  await page.getByTestId("key-dialog-close").click()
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
  // やめても準備は要るので、はじめの説明に戻る
  await page.getByTestId("key-setup-leave").click()
  await expect(page.getByTestId("key-setup-intro")).toBeVisible()
})

test("鍵の準備は先送りできず、設定画面へは行ける", async ({ page }) => {
  await loginWithOtp(page, uniqueEmail("required"), { showKeySetup: true })
  await page.goto("/")
  await expect(page.getByTestId("key-setup-intro")).toBeVisible()
  await expect(page.getByTestId("key-dialog-close")).toHaveCount(0)
  await shot(page, "15-setup-required")
  await page.getByTestId("setup-to-settings").click()
  await page.waitForURL(`${E2E_ORIGIN}/settings`)
  await expect(page.getByTestId("key-setup")).toHaveCount(0)
  await page.goto("/")
  await expect(page.getByTestId("key-setup-intro")).toBeVisible()
})

/** サーバーにある個人の商品の名前（解かないまま） */
async function rawItemNames(page: Page): Promise<string[]> {
  const { changes } = await trpcQuery<{ changes: { items: { name: string; deletedAt: string | null }[] } }>(
    page.request,
    "sync.pull",
    { protocolVersion: 3 }
  )
  return changes.items.filter((item) => !item.deletedAt).map((item) => item.name)
}

/** 復旧キーを控え、パスキーなしで準備を終える */
async function finishSetup(page: Page): Promise<string> {
  const recoveryKey = await noteRecoveryKey(page)
  await expect(page.getByTestId("key-setup-done")).toBeVisible()
  await shot(page, "16-done")
  await page.getByTestId("key-setup-done-close").click()
  return recoveryKey
}

test("前からある平文の商品もゲストの商品も暗号化され、ほかの端末は復旧キーで開いて読める", async ({ page, browser }) => {
  const suffix = Date.now().toString(36)
  const [old, guest, added] = [`前からの牛乳${suffix}`, `ゲストの卵${suffix}`, `後からのパン${suffix}`]
  const email = uniqueEmail("migrate")

  await page.goto("/")
  await page.waitForFunction(() => localStorage.getItem("guest-data-version") === "2")
  await seedTable(page, "items", [createItem({ name: guest })])
  const userId = await loginWithOtp(page, email, { showKeySetup: true })
  await seedItems({ userId, items: [{ id: crypto.randomUUID(), name: old }] })
  expect(await rawItemNames(page)).toEqual([old])

  await page.goto("/")
  const recoveryKey = await finishSetup(page)
  await waitForEncryption(page.request)
  for (const name of [old, guest]) await expect(page.getByText(name)).toBeVisible()

  await page.getByTestId("fab-add-item").click()
  await page.getByTestId("item-name-input").fill(added)
  await page.getByTestId("item-add-close").click()
  await expect.poll(async () => (await rawItemNames(page)).length).toBe(3)
  for (const name of await rawItemNames(page)) expect(name).toMatch(/^e1\.p1\./)

  await page.goto("/settings")
  await page.getByTestId("encryption-section").scrollIntoViewIfNeeded()
  await shot(page, "17-settings-migrated")

  const other = await browser.newContext({ viewport: { width: 390, height: 844 } })
  try {
    await other.addCookies(await page.context().cookies())
    const second = await other.newPage()
    await second.goto("/")
    await second.getByTestId("recovery-key-input").fill(recoveryKey)
    await second.getByTestId("unlock-recovery-submit").click()
    for (const name of [old, guest, added]) await expect(second.getByText(name)).toBeVisible()
    await shot(second, "18-second-device")
  } finally {
    await other.close()
  }
})

/** サーバーにある個人の行の、暗号化する列の値（解かないまま。論理削除された行も含む） */
async function rawValues(page: Page): Promise<string[]> {
  type Row = { name?: string | null; memo?: string | null; location?: string | null }
  const { changes, hasMore } = await trpcQuery<{ changes: Record<string, Row[]>; hasMore: boolean }>(
    page.request,
    "sync.pull",
    { protocolVersion: 3 }
  )
  expect(hasMore).toBe(false)
  return Object.values(changes)
    .flat()
    .flatMap((row) => [row.name, row.memo, row.location])
    .filter((value): value is string => typeof value === "string" && value !== "")
}

/** 鍵を準備する前の利用者の、平文のデータ（商品とメモ・タグ・リスト・リストの商品・購入場所・論理削除された商品） */
async function pushPlainData(page: Page) {
  const suffix = Date.now().toString(36)
  const names = {
    tag: `食品${suffix}`,
    item: `牛乳${suffix}`,
    memo: `低脂肪${suffix}`,
    deleted: `消した卵${suffix}`,
    list: `週末${suffix}`,
    entry: `パン${suffix}`,
    history: `先週${suffix}`,
    bought: `米${suffix}`,
    location: `駅前の店${suffix}`,
  }
  const [tag, item, deleted, list, entry, history, bought] = Array.from({ length: 7 }, () => crypto.randomUUID())
  const statuses = await syncPush(page.request, [
    { entity: "tag", entityId: tag, type: "create", patch: { name: names.tag } },
    { entity: "item", entityId: item, type: "create", patch: { name: names.item, memo: names.memo, quantity: 1, tagIds: [tag] } },
    { entity: "item", entityId: deleted, type: "create", patch: { name: names.deleted, quantity: 1, tagIds: [] } },
    { entity: "item", entityId: deleted, type: "delete" },
    { entity: "list", entityId: list, type: "create", patch: { name: names.list } },
    { entity: "listItem", entityId: entry, type: "create", patch: { listId: list, name: names.entry } },
    { entity: "list", entityId: history, type: "create", patch: { name: names.history } },
    { entity: "listItem", entityId: bought, type: "create", patch: { listId: history, name: names.bought, checked: true } },
    {
      entity: "list",
      entityId: history,
      type: "finishShopping",
      patch: { itemIds: [], checkedEntryIds: [bought], location: names.location },
    },
  ])
  expect(statuses).toEqual(Array(9).fill("applied"))
  expect((await rawValues(page)).sort()).toEqual(Object.values(names).sort())
  return { names, list }
}

/** 平文のデータが、画面にそのままの名前で出ている */
async function expectNamesOnScreen(page: Page, { names, list }: Awaited<ReturnType<typeof pushPlainData>>) {
  await page.goto("/")
  await expect(page.getByText(names.item)).toBeVisible()
  await expect(page.getByText(names.memo)).toBeVisible()
  await expect(page.getByText(names.deleted)).toHaveCount(0)
  await page.goto("/tags")
  await expect(page.getByText(names.tag)).toBeVisible()
  await page.goto("/lists")
  await page.getByTestId(`list-item-${list}`).click()
  await expect(page.getByTestId("list-name")).toContainText(names.list)
  await expect(page.getByText(names.entry)).toBeVisible()
  await page.goto("/history")
  await expect(page.getByText(names.location)).toBeVisible()
  await expect(page.getByText(names.bought)).toBeVisible()
}

/** 端末のユーザーの DB にある、個人の行と送信待ちの、暗号化する列の値（解かないまま）。closeKey なら、置いた鍵を消す */
async function localValues(page: Page, closeKey = false): Promise<string[]> {
  return page.evaluate(async (closeKey) => {
    const done = <T,>(request: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
    const name = (await indexedDB.databases()).find((db) => db.name?.startsWith("ShoppingMemosDB-u-"))?.name
    if (!name) return []
    const db = await done(indexedDB.open(name))
    try {
      type Row = { name?: string; memo?: string; location?: string; patch?: Row }
      const all = (table: string) => done<Row[]>(db.transaction(table).objectStore(table).getAll())
      const rows = (await Promise.all(["tags", "items", "lists", "listItems"].map(all))).flat()
      const queued = (await all("syncQueue")).map((op) => op.patch ?? {})
      if (closeKey) await done(db.transaction("keyStore", "readwrite").objectStore("keyStore").delete("key"))
      return [...rows, ...queued].flatMap((row) => [row.name, row.memo, row.location]).filter((value): value is string => !!value)
    } finally {
      db.close()
    }
  }, closeKey)
}

test("端末の DB の値も e1 で、鍵が閉じている間に届いた変更は、鍵を開くと読める", async ({ page, browser }) => {
  await loginWithOtp(page, uniqueEmail("local"), { showKeySetup: true })
  const data = await pushPlainData(page)
  await page.goto("/")
  const recoveryKey = await finishSetup(page)
  await waitForEncryption(page.request)
  await expect(page.getByText(data.names.item)).toBeVisible()

  // 論理削除された商品のほかは、端末にもすべてあり、どれも e1
  const kept = Object.keys(data.names).length - 1
  await expect.poll(async () => (await localValues(page)).filter((value) => value.startsWith("e1.")).length).toBe(kept)
  expect(await localValues(page)).toHaveLength(kept)

  const other = await browser.newContext({ viewport: { width: 390, height: 844 } })
  try {
    await other.addCookies(await page.context().cookies())
    const second = await other.newPage()
    await second.goto("/")
    await second.getByTestId("recovery-key-input").fill(recoveryKey)
    await second.getByTestId("unlock-recovery-submit").click()
    await expect(second.getByText(data.names.item)).toBeVisible()

    // 1 台目の鍵を閉じる
    await localValues(page, true)
    await page.reload()
    await expect(page.getByTestId("key-unlock")).toBeVisible()
    await expect(page.getByText(data.names.item)).toHaveCount(0)

    // 2 台目で商品を足す。名前は、localStorage・sessionStorage に平文で残らない
    const added = `後からの豆腐${Date.now().toString(36)}`
    await second.getByTestId("fab-add-item").click()
    await second.getByTestId("item-name-input").fill(added)
    await second.getByTestId("item-add-close").click()
    await expect.poll(async () => (await rawValues(second)).length).toBe(Object.keys(data.names).length + 1)
    expect(await second.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))).not.toContain(added)

    // 鍵が閉じたままの 1 台目にも e1 のまま届き、解除すると読める
    await page.reload()
    await expect.poll(async () => (await localValues(page)).length, { timeout: 30_000 }).toBe(kept + 1)
    for (const value of await localValues(page)) expect(value).toMatch(/^e1\.p1\./)
    await expect(page.getByTestId("key-unlock")).toBeVisible()
    await page.getByTestId("recovery-key-input").fill(recoveryKey)
    await page.getByTestId("unlock-recovery-submit").click()
    await expect(page.getByText(added)).toBeVisible()
  } finally {
    await other.close()
  }
})

test("平文のデータは鍵の準備の後にすべて e1 になり、画面の名前は変わらない", async ({ page }) => {
  await loginWithOtp(page, uniqueEmail("all-tables"), { showKeySetup: true })
  const data = await pushPlainData(page)

  await page.goto("/")
  await finishSetup(page)
  await waitForEncryption(page.request)

  const values = await rawValues(page)
  expect(values).toHaveLength(Object.keys(data.names).length)
  for (const value of values) expect(value).toMatch(/^e1\.p1\./)
  await expectNamesOnScreen(page, data)
})

test("鍵の開いた端末で作り直すと、手元のデータが新しい鍵で書き戻され、ほかの端末は気づく", async ({ page, browser }) => {
  test.setTimeout(120_000)
  const userId = await loginWithOtp(page, uniqueEmail("reset"), { showKeySetup: true })
  const data = await pushPlainData(page)
  await page.goto("/")
  const oldRecoveryKey = await finishSetup(page)
  await waitForEncryption(page.request)
  await expect(page.getByText(data.names.item)).toBeVisible()

  const other = await browser.newContext({ viewport: { width: 390, height: 844 } })
  try {
    await other.addCookies(await page.context().cookies())
    const second = await other.newPage()
    await second.goto("/")
    await second.getByTestId("recovery-key-input").fill(oldRecoveryKey)
    await second.getByTestId("unlock-recovery-submit").click()
    await expect(second.getByText(data.names.item)).toBeVisible()

    // 申し込む。手元のデータの写しが端末に残る
    await page.goto("/settings")
    await expect(page.getByTestId("encryption-open-state")).toContainText("開いています")
    await page.getByTestId("reset-details").click()
    await page.getByTestId("reset-open").click()
    await expect(page.getByTestId("reset-copy-plan")).toContainText("新しい鍵で書き戻します")
    await page.getByTestId("reset-confirmation").fill("削除")
    await shot(page, "19-reset-request-open-key")
    await page.getByTestId("reset-submit").click()
    await expect(page.getByTestId("reset-copy")).toContainText("作り直しの待ち")
    await page.getByTestId("reset-copy").scrollIntoViewIfNeeded()
    await shot(page, "20-reset-waiting")

    // 写しがある間は、ログアウトの前に確かめる
    await page.getByTestId("logout-button").click()
    await expect(page.getByText("ログアウトすると消え、戻せません")).toBeVisible()
    await shot(page, "21-logout-with-copy")
    await page.locator("dialog[open]").getByRole("button", { name: "キャンセル" }).click()

    // 鍵を開いたほかの端末に、申し込みが全画面で出る
    await second.reload()
    await expect(second.getByTestId("reset-alert")).toContainText("に消えます。心当たりがなければ取り消してください")
    await shot(second, "22-reset-alert")
    await second.getByTestId("reset-alert-close").click()

    // 7 日後に実行し、新しい鍵を準備すると、名前が元のまま書き戻る
    await ageKeyReset({ userId, days: 7 })
    await page.reload()
    await page.getByTestId("reset-execute").click()
    await page.locator("dialog[open]").getByRole("button", { name: "消して作り直す" }).click()
    await expect(page.getByTestId("key-setup-intro")).toBeVisible()
    expect(await rawValues(page)).toEqual([])
    const newRecoveryKey = await finishSetup(page)
    await waitForEncryption(page.request)
    // 論理削除された商品は、端末の画面にないので書き戻さない
    const restored = Object.keys(data.names).length - 1
    await expect.poll(async () => (await rawValues(page)).length, { timeout: 30_000 }).toBe(restored)
    for (const value of await rawValues(page)) expect(value).toMatch(/^e1\.p2\./)
    await expectNamesOnScreen(page, data)
    await page.goto("/settings")
    await expect(page.getByTestId("encryption-open-state")).toContainText("開いています")
    await expect(page.getByTestId("reset-copy")).toHaveCount(0)

    // ほかの端末は、世代の違いで気づき、新しい復旧キーを求める。古い鍵のデータは黙って捨てない
    await second.reload()
    await expect(second.getByTestId("key-unlock")).toBeVisible()
    await second.getByTestId("recovery-key-input").fill(newRecoveryKey)
    await second.getByTestId("unlock-recovery-submit").click()
    await expect(second.getByTestId("reset-copy-dialog")).toContainText("新しい鍵で書き戻しますか")
    await shot(second, "23-other-device-ask")
    // もう書き戻されている行を重ねて書き戻しても、増えない
    await second.getByTestId("reset-copy-restore").click()
    await expect(second.getByTestId("reset-copy-dialog")).toHaveCount(0)
    await expect(second.getByText(data.names.item)).toHaveCount(1)
    await second.goto("/settings")
    await expect(second.getByTestId("encryption-open-state")).toContainText("開いています")
    await expect(second.getByTestId("reset-copy")).toHaveCount(0)
    expect(await rawValues(page)).toHaveLength(restored)
  } finally {
    await other.close()
  }
})
