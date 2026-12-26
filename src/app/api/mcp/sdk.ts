import {
  ProtocolError,
  ProtocolErrorCode,
  Server,
  WebStandardStreamableHTTPServerTransport,
  createMcpHandler,
  isLegacyRequest,
  type CallToolResult,
} from "@modelcontextprotocol/server"
import type { McpTool, McpToolResult } from "@/modules/mcp/application/services/tool"

/**
 * 公式の SDK で、MCP の 1 つの要求に答える（#304 の design の D3）。
 * - サーバーは要求ごとに作り、要求をまたぐ状態を残さない
 * - 2026-07-28 の版は createMcpHandler、2025 年の版は状態なしの transport。どちらも 1 つの JSON で返す
 *   （createMcpHandler の既定に任せると、2025 年の版への応答がストリームになり、応答の後に道具が動く）
 * - SDK の作るエラーには入力の値が入ることがあるので、決まった文に置き換える
 */
export interface McpServing {
  /** この人に見せる道具 */
  tools: readonly McpTool[]
  /** 道具を動かす。ない道具（許していない道具も）は null。例外を投げない */
  call(name: string, input: unknown): Promise<McpToolResult | null>
  /** SDK の中のエラー。メッセージには入力の値が入ることがある */
  onError(error: unknown): void
}

/** ストリームでしか返せない方法。SDK の設定では止められないので、SDK に渡す前に断る */
const STREAM_METHODS = ["subscriptions/listen", "events/stream"]

const ERROR_MESSAGES: Record<number, string> = {
  [ProtocolErrorCode.ParseError]: "Parse error",
  [ProtocolErrorCode.InvalidRequest]: "Invalid request",
  [ProtocolErrorCode.MethodNotFound]: "Method not found",
  [ProtocolErrorCode.InvalidParams]: "Invalid params",
  [ProtocolErrorCode.InternalError]: "Internal error",
  [ProtocolErrorCode.UnsupportedProtocolVersion]: "Unsupported protocol version",
}

export function rpcError(status: number, code: number, id: string | number | null = null, data?: unknown): Response {
  const message = ERROR_MESSAGES[code] ?? "Server error"
  return Response.json({ jsonrpc: "2.0", error: { code, message, ...(data !== undefined && { data }) }, id }, { status })
}

function toCallToolResult(result: McpToolResult): CallToolResult {
  // cause は入れない（メッセージに入力の値が入ることがある）
  const structuredContent = result.ok
    ? result.data
    : { ...result.data, error: { code: result.code, message: result.message } }
  return {
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    structuredContent,
    ...(!result.ok && { isError: true }),
  }
}

function createServer({ tools, call, onError }: McpServing): Server {
  const server = new Server(
    { name: "shopping-memos", version: "1.0.0" },
    {
      capabilities: { tools: {} },
      // 道具の一覧はトークンの許可で変わるので、共用のキャッシュに置かせない
      cacheHints: { "tools/list": { ttlMs: 0, cacheScope: "private" } },
    }
  )
  server.onerror = onError
  server.setRequestHandler("tools/list", () => ({
    tools: tools.map(({ name, description, inputSchema, annotations }) => ({
      name,
      description,
      inputSchema,
      annotations,
    })),
  }))
  server.setRequestHandler("tools/call", async ({ params }) => {
    const result = await call(params.name, params.arguments)
    if (!result) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown tool")
    return server.projectCallToolResult(toCallToolResult(result), undefined)
  })
  return server
}

async function serveLegacy(request: Request, parsedBody: unknown, serving: McpServing): Promise<Response> {
  const server = createServer(serving)
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  })
  try {
    await server.connect(transport)
    return await transport.handleRequest(request, { parsedBody })
  } finally {
    await server.close()
  }
}

async function serveModern(request: Request, parsedBody: unknown, serving: McpServing): Promise<Response> {
  const handler = createMcpHandler(() => createServer(serving), {
    legacy: "reject",
    responseMode: "json",
    onerror: serving.onError,
    // 「json では途中の通知を捨てる」という知らせを、要求ごとに出さない
    logger: {},
  })
  try {
    return await handler.fetch(request, { parsedBody })
  } finally {
    await handler.close()
  }
}

/** 相手の版が合わないときの data。SDK のクライアントは、これを見て版を選び直す。日付の形でない値は返さない */
function versionData(data: unknown): unknown {
  const { supported, requested } = (data ?? {}) as { supported?: unknown; requested?: unknown }
  const isDate = (value: unknown) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
  return {
    supported: Array.isArray(supported) ? supported.filter(isDate) : [],
    requested: isDate(requested) ? requested : "unknown",
  }
}

/** SDK の応答を、決まったヘッダと、値の入らないエラーに作り直す */
async function cleanResponse(response: Response): Promise<{ response: Response; errorCode?: number }> {
  const text = await response.text()
  if (text === "") return { response: new Response(null, { status: response.status }) }
  if (!response.headers.get("content-type")?.startsWith("application/json")) {
    throw new Error("SDK の応答が JSON ではありません")
  }
  const body = JSON.parse(text) as { error?: { code: number; data?: unknown }; id?: string | number | null }
  if (!body.error) {
    return { response: new Response(text, { status: response.status, headers: { "content-type": "application/json" } }) }
  }
  const { code, data } = body.error
  const kept = code === ProtocolErrorCode.UnsupportedProtocolVersion ? versionData(data) : undefined
  return { response: rpcError(response.status, code, body.id ?? null, kept), errorCode: code }
}

/** parsedBody は配列でない JSON。request の本文は読まない */
export async function serveMcp(
  request: Request,
  parsedBody: unknown,
  serving: McpServing
): Promise<{ response: Response; errorCode?: number }> {
  // トークン・Cookie・URL の後ろの部分は、SDK に渡さない
  const headers = new Headers(request.headers)
  headers.delete("authorization")
  headers.delete("cookie")
  const { origin, pathname } = new URL(request.url)
  const bare = new Request(origin + pathname, { method: "POST", headers })

  if (await isLegacyRequest(bare, parsedBody)) return cleanResponse(await serveLegacy(bare, parsedBody, serving))
  const { method, id } = (parsedBody ?? {}) as { method?: unknown; id?: unknown }
  if (typeof method === "string" && STREAM_METHODS.includes(method)) {
    // ない方法に SDK が返すのと同じ番号
    const code = ProtocolErrorCode.MethodNotFound
    return { response: rpcError(404, code, typeof id === "string" || typeof id === "number" ? id : null), errorCode: code }
  }
  return cleanResponse(await serveModern(bare, parsedBody, serving))
}
