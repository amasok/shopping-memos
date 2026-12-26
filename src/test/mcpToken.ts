import {
  deriveMcpKek,
  deriveMcpProof,
  generateDataKey,
  hashSecretValue,
  importAesKey,
  wrapKeyBytes,
  type DataKeyBytes,
  type ValueKey,
} from "@/modules/e2ee/domain/crypto"
import { formatMcpToken, mcpWrapContext } from "@/modules/mcp/domain/token"

/** 端末がするトークンの準備（#304）。サーバーに送るのは id・proofHash・wrappedDataKey だけ */
export async function prepareMcpToken(userId: string, options: { dataKey?: DataKeyBytes; generation?: number } = {}) {
  const { dataKey = generateDataKey(), generation = 1 } = options
  const id = crypto.randomUUID()
  const secret = crypto.getRandomValues(new Uint8Array(32))
  const proof = await deriveMcpProof(secret, id)
  const valueKey: ValueKey = { version: generation, key: await importAesKey(dataKey) }
  return {
    id,
    token: formatMcpToken({ id, secret }),
    /** 応答とログに出てはいけない値 */
    secrets: [formatMcpToken({ id, secret }).split(".")[2], proof, Buffer.from(dataKey).toString("base64url")],
    proofHash: await hashSecretValue(proof),
    wrappedDataKey: await wrapKeyBytes(await deriveMcpKek(secret, id), mcpWrapContext(userId, id, generation), dataKey),
    valueKey,
  }
}

/** `/api/mcp` への JSON-RPC の要求。既定は 2025-11-25 の版の形 */
export function mcpRequest(
  token: string | null,
  body: unknown,
  init: { method?: string; headers?: Record<string, string>; url?: string } = {}
): Request {
  const method = init.method ?? "POST"
  return new Request(init.url ?? "https://app.example.com/api/mcp", {
    method,
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
      ...(token !== null && { authorization: `Bearer ${token}` }),
      ...init.headers,
    },
    ...(!["GET", "HEAD"].includes(method) && { body: typeof body === "string" ? body : JSON.stringify(body) }),
  })
}

export function callTool(name: string, args?: unknown) {
  return { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args ?? {} } }
}
