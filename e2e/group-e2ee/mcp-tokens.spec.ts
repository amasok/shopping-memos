import { testUUID } from "../auth/fixtures/db-helpers"
import { expect, test } from "../auth/fixtures/test"
import { callTool, issueToken } from "./agent"
import { newcomer, openApp } from "./people"

/** 外部のエージェント（MCP。#304）のトークンを、発行してから取り消すまで。MCP_SERVER を on にしたサーバー（group-e2ee）で流す */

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

  const access = await issueToken(page, "見本のエージェント")

  // 端末の変更は裏で同期されるので、届くまで呼び直す
  await expect(async () => {
    const response = await callTool(agent, access, "list_items")
    expect(response.status()).toBe(200)
    expect(await response.text()).toContain(itemName)
  }).toPass({ timeout: 30_000 })

  // 開き直した一覧に、値は出ず、最後に使った日時が出る
  await page.reload()
  const item = page.getByTestId("mcp-token-item")
  await expect(item).toContainText("見本のエージェント")
  await expect(item).not.toContainText("まだ使われていません")
  await expect(page.locator("body")).not.toContainText(access.token)

  await item.getByTestId("mcp-token-revoke").click()
  await page.getByTestId("mcp-revoke-confirm").click()
  await expect(item).toHaveCount(0)
  expect((await callTool(agent, access, "list_items")).status()).toBe(401)
  await agent.dispose()
})
