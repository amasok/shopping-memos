import type { Locator } from "@playwright/test"
import { testUUID } from "../auth/fixtures/db-helpers"
import { expect, test } from "../auth/fixtures/test"
import { callTool, issueToken } from "./agent"
import { approveJoin, createGroup, inviteByEmail, newcomer, openApp, openItems, requestJoin, type Person } from "./people"

/**
 * グループの商品を外部のエージェントに使わせる（#428）流れを、2 人の端末の画面と /api/mcp から確かめる。
 * スイッチ（E2EE_GROUP_ENCRYPTION と MCP_SERVER）を on にしたサーバー（group-e2ee）で流す
 */

/** グループの画面で opener を押し、確かめの画面で進めて、状態が変わるまで待つ */
async function confirmAgents({ page }: Person, opener: Locator, state: string): Promise<void> {
  await opener.click()
  const confirm = page.getByTestId("group-agents-confirm")
  await expect(confirm).toBeVisible()
  // 端末のグループの鍵がまだ開いていなければ、確かめの画面が残るので、押し直す（送り直しても結果は変わらない）
  await expect(async () => {
    if (await confirm.isVisible()) await confirm.click({ timeout: 5_000 })
    await expect(page.getByTestId("group-agents-state")).toHaveText(state, { timeout: 5_000 })
  }).toPass({ timeout: 30_000 })
  await expect(confirm).toHaveCount(0)
}

test("全員が許可するとエージェントがグループに商品を足せて、ほかのメンバーに知らせ、オフにすると断られる", async ({
  browser,
  playwright,
}) => {
  test.setTimeout(180_000)
  const owner = await newcomer(browser, "見本 太郎")
  const member = await newcomer(browser, "見本 花子")
  await openApp(owner)
  await openApp(member)
  const groupId = await createGroup(owner, "見本の家族")
  await inviteByEmail(owner, groupId, member.email)
  await member.page.goto("/groups")
  await requestJoin(member)
  await owner.page.goto(`/groups/${groupId}`)
  await approveJoin(owner)
  // 名前が読めたら、グループの鍵が届いている
  await member.page.goto("/groups")
  await expect(member.page.getByText("見本の家族")).toBeVisible({ timeout: 30_000 })

  const toggle = owner.page.getByTestId("group-agents-toggle")
  await expect(toggle).toHaveText("オンにする")
  await confirmAgents(owner, toggle, "許可を待っています")
  await member.page.goto(`/groups/${groupId}`)
  await confirmAgents(member, member.page.getByTestId("group-agents-allow"), "使えます")

  const access = await issueToken(owner.page, "見本のエージェント", { groups: true })
  const agent = await playwright.request.newContext()
  const addItems = async (...names: string[]) => {
    const response = await callTool(agent, access, "add_items", {
      request_id: testUUID(),
      group_id: groupId,
      items: names.map((name) => ({ name })),
    })
    expect(response.status()).toBe(200)
    return ((await response.json()) as { result: { isError?: boolean; structuredContent: unknown } }).result
  }
  const added = await addItems("見本の卵", "見本の牛乳")
  expect(added.structuredContent).toMatchObject({ items: [{ status: "done" }, { status: "done" }] })

  await openItems(member, groupId)
  await expect(
    member.page.getByTestId("home-notices").getByTestId("notice-group_agent_items_added")
  ).toContainText("「見本の家族」の商品を、見本 太郎さんのエージェントが 2 件追加しました", { timeout: 30_000 })
  for (const name of ["見本の卵", "見本の牛乳"]) {
    await expect(member.page.getByText(name)).toBeVisible({ timeout: 30_000 })
  }

  await owner.page.goto(`/groups/${groupId}`)
  await expect(toggle).toHaveText("オフにする")
  await confirmAgents(owner, toggle, "オフ")
  const refused = await addItems("見本の豆乳")
  expect(refused).toMatchObject({ isError: true, structuredContent: { error: { code: "group_unavailable" } } })
  await agent.dispose()
})
