import type { APIRequestContext, APIResponse, Page } from "@playwright/test"
import { expect } from "../auth/fixtures/test"
import { E2E_GROUP_E2EE_ORIGIN as ORIGIN } from "../ports"

/** 外部のエージェント（MCP。#304・#428）の E2E の、トークンの発行と道具の呼び出し */

export interface AgentAccess {
  endpoint: string
  token: string
}

/** 設定の画面でトークンを発行する。鍵の開き直しは autoUnlock が進めるか、この端末の鍵で続ける */
export async function issueToken(page: Page, name: string, options: { groups?: boolean } = {}): Promise<AgentAccess> {
  await page.goto("/settings")
  await page.getByTestId("mcp-issue-open").click()
  await page.getByTestId("mcp-issue-next").click()
  await page.getByTestId("mcp-token-name").fill(name)
  if (options.groups) await page.getByTestId("mcp-scope-groups").check()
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
  return { endpoint, token }
}

/** エージェントとして道具を呼ぶ（Cookie のない要求） */
export function callTool(
  agent: APIRequestContext,
  { endpoint, token }: AgentAccess,
  name: string,
  args: Record<string, unknown> = {}
): Promise<APIResponse> {
  return agent.post(endpoint, {
    headers: {
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      "MCP-Protocol-Version": "2025-11-25",
    },
    data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
  })
}
