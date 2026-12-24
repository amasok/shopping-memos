import type { APIRequestContext } from "@playwright/test"
import { testUUID } from "../auth/fixtures/db-helpers"
import { expect, test } from "../auth/fixtures/test"
import { E2E_GROUP_E2EE_ORIGIN as ORIGIN } from "../ports"
import { newcomer, openApp } from "./people"

/** 外部のエージェント（MCP。#304）のトークンを、発行してから取り消すまで。MCP_SERVER を on にしたサーバー（group-e2ee）で流す */

/** エージェントとして、商品の一覧の道具を呼ぶ（Cookie のない要求） */
function listItems(agent: APIRequestContext, endpoint: string, token: string) {
  return agent.post(endpoint, {
    headers: {
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      "MCP-Protocol-Version": "2025-11-25",
    },
    data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_items", arguments: {} } },
  })
}

test("設定で発行したトークンで個人の商品が見え、取り消すと 401 になる", async ({ browser, playwright }) => {
  test.setTimeout(120_000)
  const person = await newcomer(browser, "見本 太郎")
  await openApp(person)
  const { page } = person
  const agent = await playwright.request.newContext()
  const itemName = `見本の卵 ${testUUID().slice(0, 8)}`

  await page.getByTestId("fab-add-item").click()
  await page.getByTestId("item-name-input").fill(itemName)
  await page.getByTestId("item-add-close").click()
  await expect(page.getByText(itemName)).toBeVisible()

  // 発行する。鍵の開き直しは autoUnlock が進めるか、この端末の鍵で続ける
  await page.goto("/settings")
  await page.getByTestId("mcp-issue-open").click()
  await page.getByTestId("mcp-issue-next").click()
  await page.getByTestId("mcp-token-name").fill("見本のエージェント")
  await page.getByTestId("mcp-issue-to-unlock").click()
  const shown = page.getByTestId("mcp-token")
  const stored = page.getByTestId("unlock-stored")
  await expect(shown.or(stored)).toBeVisible()
  if (await stored.isVisible()) await stored.click()
  await expect(shown).toBeVisible()
  const token = await shown.innerText()
  const endpoint = await page.getByTestId("mcp-endpoint").innerText()
  expect(endpoint).toBe(`${ORIGIN}/api/mcp`)
  await page.getByTestId("mcp-issue-done").click()

  // 端末の変更は裏で同期されるので、届くまで呼び直す
  await expect(async () => {
    const response = await listItems(agent, endpoint, token)
    expect(response.status()).toBe(200)
    expect(await response.text()).toContain(itemName)
  }).toPass({ timeout: 30_000 })

  // 開き直した一覧に、値は出ず、最後に使った日時が出る
  await page.reload()
  const item = page.getByTestId("mcp-token-item")
  await expect(item).toContainText("見本のエージェント")
  await expect(item).not.toContainText("まだ使われていません")
  await expect(page.locator("body")).not.toContainText(token)

  await item.getByTestId("mcp-token-revoke").click()
  await page.getByTestId("mcp-revoke-confirm").click()
  await expect(item).toHaveCount(0)
  expect((await listItems(agent, endpoint, token)).status()).toBe(401)
  await agent.dispose()
})
