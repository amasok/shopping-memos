import { fetchRequestHandler } from "@trpc/server/adapters/fetch"
import { appRouter } from "@/infrastructure/trpc/routers"
import { createContext } from "@/infrastructure/trpc/server"
import { enforceRequestLimits } from "@/infrastructure/trpc/request-limits"
import { resolveAuthEnv } from "@/infrastructure/auth/env"
import { crossOriginResponse, isSameOriginRequest } from "@/lib/security/origin"
import { logTrpcError } from "@/infrastructure/trpc/logError"

const ENDPOINT = "/api/trpc"

/**
 * tRPC API ハンドラー
 * Next.js App Router用
 */
const handler = async (req: Request) => {
  // 別のオリジンからの mutation（POST）を断る（#61 A3a 3.3。design の D6。#71 の残り）
  if (req.method === "POST" && !isSameOriginRequest(req, resolveAuthEnv(process.env).trustedOrigins)) {
    return crossOriginResponse()
  }

  // バッチ件数とボディの大きさの上限（#72）
  const checked = await enforceRequestLimits(req, ENDPOINT)
  if ("response" in checked) return checked.response

  return fetchRequestHandler({
    endpoint: ENDPOINT,
    req: checked.request,
    router: appRouter,
    createContext,
    onError: logTrpcError,
  })
}

export { handler as GET, handler as POST }
