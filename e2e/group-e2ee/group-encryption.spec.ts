import { addGroupMember, seedGroup, seedItems, testUUID } from "../auth/fixtures/db-helpers"
import { expect, test } from "../auth/fixtures/test"
import { E2E_GROUP_E2EE_ORIGIN as ORIGIN } from "../ports"
import { createGroup, inviteByEmail, newcomer, openApp, prepareIfAsked, requestJoin, type Person } from "./people"

/**
 * グループのデータの暗号化（#300）を、2 人の端末の画面から確かめる。
 * スイッチ（E2EE_GROUP_ENCRYPTION）を on にしたサーバーで動く（playwright.config.ts の group-e2ee）。
 * 利用者は実行ごとに新しく作るので、ほかのテストのデータに触らない
 */

/** グループを選んで、ホームの一覧を開く */
async function openItems({ page }: Person, groupId: string): Promise<void> {
  await page.evaluate((id) => localStorage.setItem("selectedGroupId", id), groupId)
  await page.goto("/")
}

/** サーバーが持っている、グループの商品の名前とグループの名前（解かずに、そのまま） */
async function storedNames({ page }: Person, groupId: string): Promise<string[]> {
  const query = async <T>(path: string, input?: unknown): Promise<T> => {
    const search = input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify({ json: input }))}`
    const res = await page.request.get(`${ORIGIN}/api/trpc/${path}${search}`, { headers: { Origin: ORIGIN } })
    expect(res.ok(), `${path}: ${res.status()}`).toBe(true)
    return ((await res.json()) as { result: { data: { json: T } } }).result.data.json
  }
  const { changes } = await query<{ changes: { items: { name: string; groupId: string | null }[] } }>("sync.pull", {
    protocolVersion: 4,
  })
  const groups = await query<{ id: string; name: string }[]>("identity.getGroups")
  return [
    ...changes.items.filter((item) => item.groupId === groupId).map((item) => item.name),
    ...groups.filter((group) => group.id === groupId).map((group) => group.name),
  ]
}

test.describe("グループのデータの暗号化", () => {
  test.setTimeout(180_000)

  test("招待した人が申し込んで承認されると、前からある商品も読める", async ({ browser }) => {
    const owner = await newcomer(browser, "見本 太郎")
    const guest = await newcomer(browser, "見本 花子")
    await openApp(owner)
    await openApp(guest)

    // 新しいグループは最初から暗号化される
    const groupId = await createGroup(owner, "見本の家族")
    await openItems(owner, groupId)
    await owner.page.getByTestId("fab-add-item").click()
    await owner.page.getByTestId("item-name-input").fill("招待の前の卵")
    await owner.page.getByTestId("item-add-close").click()
    await expect(owner.page.getByText("招待の前の卵")).toBeVisible()

    await inviteByEmail(owner, groupId, guest.email)
    // 暗号化したグループでは、8 文字のコードは出ない
    await expect(owner.page.getByTestId("group-invite-code")).toHaveCount(0)

    await guest.page.goto("/groups")
    await requestJoin(guest)
    const number = (await guest.page.getByTestId("confirmation-number").textContent())!

    await owner.page.goto(`/groups/${groupId}`)
    const request = owner.page.getByTestId("join-request")
    await expect(request).toContainText("見本 花子")
    // 2 人の画面の確認番号がそろう
    await expect(request.getByTestId("confirmation-number")).toHaveText(number)
    await owner.page.getByTestId("join-request-approve").click()
    await expect(request).toHaveCount(0)

    await guest.page.goto("/groups")
    await expect(guest.page.getByText("見本の家族")).toBeVisible({ timeout: 30_000 })
    await openItems(guest, groupId)
    await expect(guest.page.getByText("招待の前の卵")).toBeVisible({ timeout: 30_000 })

    const names = await storedNames(guest, groupId)
    expect(names).toHaveLength(2)
    for (const name of names) expect(name).toMatch(/^e1\.g/)
  })

  test("今ある平文のグループは、全員の準備がそろうと切り替わり、2 人とも前からの商品を読める", async ({ browser }) => {
    const owner = await newcomer(browser, "見本 太郎")
    const member = await newcomer(browser, "見本 花子")
    const groupId = testUUID()
    await seedGroup({
      groupId,
      groupName: "前からの家族",
      ownerUserId: owner.userId,
      inviteCode: groupId.replaceAll("-", "").slice(0, 8).toUpperCase(),
    })
    await addGroupMember({ groupId, userId: member.userId })
    await seedItems({ userId: owner.userId, groupId, items: [{ id: testUUID(), name: "平文の頃の牛乳" }] })

    // 1 人だけでは切り替わらず、準備がまだの人の名前が出る
    await openApp(owner)
    await owner.page.goto(`/groups/${groupId}`)
    await prepareIfAsked(owner.page)
    await owner.page.reload()
    await expect(owner.page.getByTestId("group-readiness")).toContainText("まだ準備ができていない人: 見本 花子。", {
      timeout: 30_000,
    })
    expect(await storedNames(owner, groupId)).toEqual(["平文の頃の牛乳", "前からの家族"])

    // もう 1 人がアプリを開くと切り替わる
    await openApp(member)
    await member.page.goto(`/groups/${groupId}`)
    await prepareIfAsked(member.page)
    await expect(async () => {
      await member.page.goto(`/groups/${groupId}`)
      // 切り替えは開いた画面の同期が進める。途中で開き直して止めないよう、サーバーに平文が残らなくなるまで待つ
      await expect
        .poll(() => storedNames(member, groupId), { timeout: 10_000 })
        .toEqual([expect.stringMatching(/^e1\.g/), expect.stringMatching(/^e1\.g/)])
    }).toPass({ timeout: 90_000 })

    for (const person of [owner, member]) {
      await openItems(person, groupId)
      await expect(person.page.getByText("平文の頃の牛乳")).toBeVisible({ timeout: 30_000 })
      await person.page.goto(`/groups/${groupId}`)
      await expect(person.page.getByTestId("group-name")).toContainText("前からの家族")
      await expect(person.page.getByTestId("group-readiness")).toHaveCount(0)
      await expect(person.page.getByTestId("group-key-waiting")).toHaveCount(0)
      await expect(person.page.getByTestId("group-invite-code")).toHaveCount(0)
    }
  })
})
