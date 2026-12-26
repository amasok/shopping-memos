import { errorKind } from "@/infrastructure/logging/safeErrorSummary"
import { clientIpKey } from "@/infrastructure/http/clientIp"
import type { Limiter } from "@/infrastructure/rate-limit/limiter"
import { readBodyWithLimit } from "@/infrastructure/trpc/request-limits"
import { isSameOriginRequest } from "@/lib/security/origin"
import type { McpAuthenticator, McpSession } from "@/modules/mcp/application/services/McpAuthenticator"
import type { McpTool, McpToolResult } from "@/modules/mcp/application/services/tool"
import { rpcError, serveMcp } from "./sdk"

const MAX_BODY_BYTES = 256 * 1024
const PARSE_ERROR = -32700
const INVALID_REQUEST = -32600
const INTERNAL_ERROR = -32603

/** ログに残すもの（#304 の design の D6）。トークンとその ID・入力・応答・エラーのメッセージ・利用者・IP は入れない */
export interface McpLogEntry {
  status: number
  /** 道具の名前。ない道具は、入力の値なので unknown にする */
  tool: string | null
  /** 成功か、断った理由の符号 */
  result: string
  ms: number
  errorKind?: string
}

export interface McpEndpointDeps {
  isOn(): boolean
  trustedOrigins(): readonly string[]
  perIp: Pick<Limiter, "check">
  perToken: Pick<Limiter, "check">
  /** 書く道具の、利用者ごとの上限。前から順に数え、断ったら後は数えない（短い窓を先に置く） */
  writeLimits: readonly Pick<Limiter, "check">[]
  authenticator: Pick<McpAuthenticator, "authenticate" | "recordUse">
  tools: readonly McpTool[]
  log(entry: McpLogEntry): void
}

function refuse(status: number, error: string, headers?: HeadersInit): Response {
  return Response.json({ error }, { status, headers })
}

function parseJson(bytes: Uint8Array): { value: unknown } | null {
  try {
    return { value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) }
  } catch {
    // JSON.parse のエラーのメッセージには、本文の一部が入る
    return null
  }
}

/** 書く道具の回数を数える。トークンを替えても、同じ人なら合わせて数える */
async function refuseTooManyWrites(
  { annotations }: McpTool,
  userId: string,
  limits: McpEndpointDeps["writeLimits"]
): Promise<McpToolResult | null> {
  if (annotations.readOnlyHint) return null
  for (const limit of limits) {
    const { ok, retryAfterSec } = await limit.check(userId)
    if (ok) continue
    return {
      ok: false,
      code: "rate_limited",
      message: `書く道具を呼びすぎています。何も書いていません。${retryAfterSec} 秒待ってから、もう一度呼んでください。`,
      data: { retry_after_seconds: retryAfterSec },
    }
  }
  return null
}

/** 確かめの済んだ人の要求に答える */
async function serve(
  request: Request,
  session: McpSession,
  { perToken, writeLimits, authenticator, tools }: McpEndpointDeps,
  entry: McpLogEntry
): Promise<Response> {
  const noteError = (error: unknown) => {
    entry.errorKind ??= errorKind(error)
  }
  const limited = await perToken.check(session.tokenId)
  if (!limited.ok) {
    entry.result = "rate_limited"
    return refuse(429, "Too many requests", { "Retry-After": String(limited.retryAfterSec) })
  }
  // 日時を書けなくても、要求には答える
  await authenticator.recordUse(session).catch(noteError)

  const bytes = await readBodyWithLimit(request, MAX_BODY_BYTES)
  if (!bytes) {
    entry.result = "too_large"
    return refuse(413, "Request too large")
  }
  const body = parseJson(bytes)
  // 配列（まとめ送り）は、1 つの要求で回数の上限を何倍もすり抜けられるので受けない
  if (!body || Array.isArray(body.value)) {
    entry.result = "bad_request"
    return rpcError(400, body ? INVALID_REQUEST : PARSE_ERROR)
  }

  // グループを選ぶ欄は、許したトークンにだけ見せる。ほかのトークンでは、知らない欄として断る
  const allowed = tools
    .filter(({ scope }) => session.allows(scope))
    .map((tool) => (session.allows("groups") && tool.withGroups) || tool)
  const { response, errorCode } = await serveMcp(request, body.value, {
    tools: allowed,
    onError: noteError,
    async call(name, input): Promise<McpToolResult | null> {
      const tool = allowed.find((candidate) => candidate.name === name)
      entry.tool = tool?.name ?? "unknown"
      if (!tool) return null
      try {
        const result = (await refuseTooManyWrites(tool, session.userId, writeLimits)) ?? (await tool.run(input, session))
        if (!result.ok) {
          entry.result = result.code
          if (result.cause !== undefined) noteError(result.cause)
        }
        return result
      } catch (error) {
        noteError(error)
        entry.result = "internal_error"
        return { ok: false, code: "internal_error", message: "処理に失敗しました。時間をおいて、もう一度試してください。" }
      }
    },
  })
  if (errorCode !== undefined) entry.result = `rpc_error ${errorCode}`
  return response
}

async function handle(request: Request, deps: McpEndpointDeps, entry: McpLogEntry): Promise<Response> {
  if (request.method !== "POST") {
    entry.result = "method_not_allowed"
    return refuse(405, "Method not allowed", { Allow: "POST" })
  }
  const limited = await deps.perIp.check(clientIpKey(request.headers))
  if (!limited.ok) {
    entry.result = "rate_limited"
    return refuse(429, "Too many requests", { "Retry-After": String(limited.retryAfterSec) })
  }
  if (!isSameOriginRequest(request, deps.trustedOrigins())) {
    entry.result = "forbidden"
    return refuse(403, "Forbidden")
  }
  const session = await deps.authenticator.authenticate(request.headers.get("authorization"))
  if (!session) {
    entry.result = "unauthorized"
    return refuse(401, "Unauthorized", { "WWW-Authenticate": "Bearer" })
  }
  try {
    return await serve(request, session, deps, entry)
  } finally {
    session.close()
  }
}

/** `/api/mcp` の要求を確かめて答える（#304 の design の D3）。Cookie と URL は見ない。CORS のヘッダは返さない */
export function createMcpEndpoint(deps: McpEndpointDeps): (request: Request) => Promise<Response> {
  return async (request) => {
    if (!deps.isOn()) return finish(refuse(404, "Not found"))
    const startedAt = performance.now()
    const entry: McpLogEntry = { status: 500, tool: null, result: "ok", ms: 0 }
    let response: Response
    try {
      response = await handle(request, deps, entry)
    } catch (error) {
      entry.result = "internal_error"
      entry.errorKind = errorKind(error)
      response = rpcError(500, INTERNAL_ERROR)
    }
    entry.status = response.status
    entry.ms = Math.round(performance.now() - startedAt)
    deps.log(entry)
    return finish(response)
  }
}

function finish(response: Response): Response {
  response.headers.set("Cache-Control", "no-store")
  return response
}
