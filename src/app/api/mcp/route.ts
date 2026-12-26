import { resolveAuthEnv } from "@/infrastructure/auth/env"
import { db } from "@/infrastructure/db/drizzle/client"
import { isMcpServerOn } from "@/infrastructure/env/switches"
import { policies } from "@/infrastructure/rate-limit/policies"
import { McpAuthenticator } from "@/modules/mcp/application/services/McpAuthenticator"
import { createAddItemsTool } from "@/modules/mcp/application/services/addItemsTool"
import { createShoppingListTool } from "@/modules/mcp/application/services/createShoppingListTool"
import { createDeleteItemsTool } from "@/modules/mcp/application/services/deleteItemsTool"
import { createListGroupsTool } from "@/modules/mcp/application/services/listGroupsTool"
import { createListItemsTool } from "@/modules/mcp/application/services/listItemsTool"
import { createUpdateItemTool } from "@/modules/mcp/application/services/updateItemTool"
import type { McpWriteDeps } from "@/modules/mcp/application/services/writeRequest"
import { mcpTokenEnvironment } from "@/modules/mcp/domain/token"
import { DrizzleMcpItemReader } from "@/modules/mcp/infrastructure/DrizzleMcpItemReader"
import { DrizzleMcpTokenRepository } from "@/modules/mcp/infrastructure/DrizzleMcpTokenRepository"
import { guardAgentWrites } from "@/modules/mcp/infrastructure/usableGroup"
import { noteMcpWrite } from "@/modules/mcp/infrastructure/writeNotice"
import { syncPushService } from "@/modules/sync/application/services/SyncPushService"
import { createMcpEndpoint } from "./endpoint"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

const environment = mcpTokenEnvironment(process.env.VERCEL_ENV)
const reader = new DrizzleMcpItemReader(db)
const writeDeps: McpWriteDeps = {
  reader,
  writer: syncPushService,
  guardGroup: guardAgentWrites,
  noteWrite: (userId, note) => noteMcpWrite(db, userId, note),
}

/** 外部のエージェントの入口（MCP。#304）。MCP_SERVER が on のときだけ開く */
const handler = createMcpEndpoint({
  isOn: () => isMcpServerOn(),
  trustedOrigins: () => resolveAuthEnv(process.env).trustedOrigins,
  perIp: policies.mcpPerIp,
  perToken: policies.mcpPerToken,
  writeLimits: [policies.mcpWritePerMinute, policies.mcpWritePerDay],
  authenticator: new McpAuthenticator({ repository: new DrizzleMcpTokenRepository(db, environment), environment }),
  tools: [
    createListGroupsTool(reader),
    createListItemsTool(reader),
    createAddItemsTool(writeDeps),
    createUpdateItemTool(writeDeps),
    createShoppingListTool(writeDeps),
    createDeleteItemsTool(writeDeps),
  ],
  log: (entry) => console.info(`[mcp] ${JSON.stringify(entry)}`),
})

// off のときにどの方法でも 404 にするため、使わない方法も渡す
export {
  handler as GET,
  handler as HEAD,
  handler as POST,
  handler as PUT,
  handler as PATCH,
  handler as DELETE,
  handler as OPTIONS,
}
