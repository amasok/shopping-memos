import { type Browser, type Page } from "@playwright/test"
import { loginWithOtp } from "../auth/fixtures/auth-helpers"
import { testUUID, waitForSyncQueueEmpty } from "../auth/fixtures/db-helpers"
import { waitForEncryption } from "../auth/fixtures/e2ee-helpers"
import { expect } from "../auth/fixtures/test"
import { E2E_GROUP_E2EE_ORIGIN as ORIGIN } from "../ports"

/** 暗号化したグループの E2E（#300）の、利用者とグループの操作 */

export interface Person {
  page: Page
  userId: string
  email: string
}

/** 新しい利用者の端末。ログインして、個人のデータの準備まで済ませる */
export async function newcomer(browser: Browser, name: string): Promise<Person> {
  const context = await browser.newContext({ baseURL: ORIGIN })
  const page = await context.newPage()
  const email = `group-${testUUID()}@e2e-test.local`
  const userId = await loginWithOtp(page, email, { displayName: name, origin: ORIGIN })
  return { page, userId, email }
}

/** この人として、サーバーの tRPC を読む。値は解かずに、そのまま返す */
async function query<T>({ page }: Person, path: string, input?: unknown): Promise<T> {
  const search = input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify({ json: input }))}`
  const res = await page.request.get(`${ORIGIN}/api/trpc/${path}${search}`, { headers: { Origin: ORIGIN } })
  expect(res.ok(), `${path}: ${res.status()}`).toBe(true)
  return ((await res.json()) as { result: { data: { json: T } } }).result.data.json
}

/** サーバーがこの人に返す、グループの商品の名前とグループの名前（解かずに、そのまま） */
export async function storedNames(person: Person, groupId: string): Promise<string[]> {
  const { changes } = await query<{ changes: { items: { name: string; groupId: string | null }[] } }>(
    person,
    "sync.pull",
    { protocolVersion: 4 }
  )
  const groups = await query<{ id: string; name: string }[]>(person, "identity.getGroups")
  return [
    ...changes.items.filter((item) => item.groupId === groupId).map((item) => item.name),
    ...groups.filter((group) => group.id === groupId).map((group) => group.name),
  ]
}

/** アプリを開く。個人のデータの暗号化が済むと、グループの切り替えの条件の 1 つを満たす */
export async function openApp({ page }: Person): Promise<void> {
  await page.goto("/")
  await waitForEncryption(page.request)
}

/** 出ている「グループの暗号化の準備をする」を押して済ませる。鍵の画面は、この端末の鍵で続けるか、autoUnlock が進める */
export async function prepare(page: Page): Promise<void> {
  await page.getByTestId("group-encryption-prepare").click()
  const setup = page.getByTestId("group-encryption-setup")
  const stored = page.getByTestId("unlock-stored")
  await expect(async () => {
    if (await stored.isVisible()) await stored.click({ timeout: 2_000 })
    await expect(setup).toHaveCount(0, { timeout: 2_000 })
  }).toPass({ timeout: 20_000 })
}

/** 「グループの暗号化の準備をする」が出ていれば済ませる */
export async function prepareIfAsked(page: Page): Promise<void> {
  const button = page.getByTestId("group-encryption-prepare")
  if (!(await button.waitFor({ timeout: 3_000 }).then(() => true, () => false))) return
  await prepare(page)
}

/** 画面から新しいグループ（最初から暗号化される）を作り、その画面を開いて、ID を返す。先に openApp で開いておく */
export async function createGroup(person: Person, name: string): Promise<string> {
  const { page } = person
  // 公開鍵の登録は、鍵が開いた後に裏で進む。済む前は作成のシートで準備を求められるので、待つ
  await expect
    .poll(async () => (await query<{ identity: unknown }>(person, "groupKeys.listMyWraps")).identity !== null, {
      timeout: 30_000,
      message: "グループの暗号化の準備が終わらない",
    })
    .toBe(true)
  await page.goto("/groups")
  await page.getByTestId("group-create-button").click()
  await page.getByTestId("group-create-name-input").fill(name)
  await page.getByTestId("group-create-submit").click()
  await page.getByTestId("bottom-sheet").waitFor({ state: "hidden" })
  await page.locator('[data-testid^="group-item-"]').filter({ hasText: name }).locator("a").click()
  await page.waitForURL(/\/groups\/[^/]+$/)
  const groupId = page.url().split("/").at(-1)!
  expect(await storedNames(person, groupId)).toEqual([expect.stringMatching(/^e1\.g/)])
  return groupId
}

/** グループの画面から、メールで招待する */
export async function inviteByEmail({ page }: Person, groupId: string, email: string): Promise<void> {
  await page.goto(`/groups/${groupId}`)
  await page.getByTestId("group-invite-button").click()
  await page.getByTestId("email-invite-input").fill(email)
  await page.getByTestId("email-invite-submit").click()
  await expect(page.getByTestId("email-invite-item")).toBeVisible()
}

/** 開いているグループの一覧で、届いた招待から参加を申し込む */
export async function requestJoin({ page }: Person): Promise<void> {
  await page.getByTestId("received-invite-join").click()
  await prepareIfAsked(page)
  await expect(async () => {
    const join = page.getByTestId("received-invite-join")
    if (await join.isVisible()) await join.click()
    await expect(page.getByTestId("received-invite-waiting")).toBeVisible({ timeout: 5_000 })
  }).toPass({ timeout: 30_000 })
}

/** 開いているグループの画面で、届いた申し込みを承認する */
export async function approveJoin({ page }: Person): Promise<void> {
  await page.getByTestId("join-request-approve").click()
  await expect(page.getByTestId("join-request")).toHaveCount(0)
}

/** メールの招待と承認で、member をグループに入れる。member の端末に鍵が届くまで待つ */
export async function addMember(owner: Person, member: Person, groupId: string, groupName: string): Promise<void> {
  await inviteByEmail(owner, groupId, member.email)
  await member.page.goto("/groups")
  await requestJoin(member)
  await owner.page.goto(`/groups/${groupId}`)
  await approveJoin(owner)
  // 名前が読めたら、グループの鍵が届いている
  await member.page.goto("/groups")
  await expect(member.page.getByTestId(`group-item-${groupId}`)).toContainText(groupName, { timeout: 30_000 })
}

/** 新しい 2 人と、その 2 人のグループを用意する */
export async function createSharedGroup(
  browser: Browser,
  groupName: string
): Promise<{ owner: Person; member: Person; groupId: string }> {
  const owner = await newcomer(browser, "見本 太郎")
  const member = await newcomer(browser, "見本 花子")
  await openApp(owner)
  await openApp(member)
  const groupId = await createGroup(owner, groupName)
  await addMember(owner, member, groupId, groupName)
  return { owner, member, groupId }
}

/** グループ（なければ個人）を選んで、画面（なければホームの一覧）を開く */
export async function openItems({ page }: Person, groupId?: string, path = "/"): Promise<void> {
  await page.evaluate((id) => localStorage.setItem("selectedGroupId", id), groupId ?? "undefined")
  await page.goto(path)
}

/** 開いているホームの一覧で、選んでいるグループ（なければ個人）に商品を足し、サーバーに届くまで待つ */
export async function addItem({ page, userId }: Person, name: string): Promise<void> {
  await page.getByTestId("fab-add-item").click()
  await page.getByTestId("item-name-input").fill(name)
  await page.getByTestId("item-add-close").click()
  await expect(page.getByTestId("item-list")).toContainText(name)
  await waitForSyncQueueEmpty(page, userId)
}
