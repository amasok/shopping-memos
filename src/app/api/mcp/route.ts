import { resolveAuthEnv } from "@/infrastructure/auth/env"
import { db } from "@/infrastructure/db/drizzle/client"
import { isMcpServerOn } from "@/infrastructure/env/switches"
import { policies } from "@/infrastructure/rate-limit/policies"
import { McpAuthenticator } from "@/modules/mcp/application/services/McpAuthenticator"
import { createListItemsTool } from "@/modules/mcp/application/services/listItemsTool"
import { mcpTokenEnvironment } from "@/modules/mcp/domain/token"
import { DrizzleMcpItemReader } from "@/modules/mcp/infrastructure/DrizzleMcpItemReader"
import { DrizzleMcpTokenRepository } from "@/modules/mcp/infrastructure/DrizzleMcpTokenRepository"
import { createMcpEndpoint } from "./endpoint"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

const environment = mcpTokenEnvironment(process.env.VERCEL_ENV)

/** 外部のエージェントの入口（MCP。#304）。MCP_SERVER が on のときだけ開く */
const handler = createMcpEndpoint({
  isOn: () => isMcpServerOn(),
  trustedOrigins: () => resolveAuthEnv(process.env).trustedOrigins,
  perIp: policies.mcpPerIp,
  perToken: policies.mcpPerToken,
  authenticator: new McpAuthenticator({ repository: new DrizzleMcpTokenRepository(db, environment), environment }),
  tools: [createListItemsTool(new DrizzleMcpItemReader(db))],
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
