// @vitest-environment node
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { encryptValue } from "@/modules/e2ee/domain/crypto"
import { McpAuthenticator } from "@/modules/mcp/application/services/McpAuthenticator"
import { createAddItemsTool } from "@/modules/mcp/application/services/addItemsTool"
import { createDeleteItemsTool } from "@/modules/mcp/application/services/deleteItemsTool"
import { createListGroupsTool } from "@/modules/mcp/application/services/listGroupsTool"
import { createListItemsTool } from "@/modules/mcp/application/services/listItemsTool"
import type { McpItemPage } from "@/modules/mcp/domain/repositories/McpItemReader"
import type { McpTokenRecord } from "@/modules/mcp/domain/repositories/McpTokenRepository"
import { callTool, mcpRequest, prepareMcpToken } from "@/test/mcpToken"
import { createMcpEndpoint, type McpLogEntry } from "../endpoint"

/** `/api/mcp` の入口（#304）。DB は偽物で、SDK・鍵・道具は本物を使う */
const NOW = new Date("2026-12-25T00:00:00Z")
const USER = "11111111-1111-4111-8111-111111111111"
const ITEM_ID = "22222222-2222-4222-8222-222222222222"
const SECRET_NAME = "ひみつの商品"
const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }
const pass = { check: async () => ({ ok: true, retryAfterSec: 1 }) }

const openWrap = vi.fn((sealed: string) => sealed.replace(/^s1:/, ""))
const touch = vi.fn(async () => {})
const find = vi.fn<(id: string) => Promise<McpTokenRecord | null>>()
const read = vi.fn<() => Promise<McpItemPage>>()
let logs: McpLogEntry[]
let consoles: ReturnType<typeof vi.spyOn>[]
let issued: Awaited<ReturnType<typeof prepareMcpToken>>
let record: McpTokenRecord

function endpoint(overrides: Partial<Parameters<typeof createMcpEndpoint>[0]> = {}) {
  return createMcpEndpoint({
    isOn: () => true,
    trustedOrigins: () => ["https://app.example.com"],
    perIp: pass,
    perToken: pass,
    writeLimits: [pass, pass],
    authenticator: new McpAuthenticator({
      repository: { find, touch, openWrap },
      environment: "production",
      now: () => NOW,
    }),
    tools: [createListItemsTool({ read })],
    log: (entry) => logs.push(entry),
    ...overrides,
  })
}

beforeEach(async () => {
  logs = []
  consoles = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => {})
  )
  issued = await prepareMcpToken(USER)
  record = {
    id: issued.id,
    userId: USER,
    proofHash: issued.proofHash,
    sealedWrap: `s1:${issued.wrappedDataKey}`,
    keyGeneration: 1,
    scopes: ["read"],
    environment: "production",
    expiresAt: new Date(NOW.getTime() + 1000),
    lastUsedAt: null,
    keySet: { generation: 1, authKeyHash: "h", encryptionStartedAt: NOW },
  }
  find.mockReset().mockImplementation(async (id) => (id === record.id ? record : null))
  const name = await encryptValue(issued.valueKey, { table: "items", column: "name", rowId: ITEM_ID }, SECRET_NAME)
  read.mockReset().mockResolvedValue({
    generation: 1,
    migrated: true,
    group: null,
    rows: [{ id: ITEM_ID, at: "1", name, quantity: 2, memo: null, purchased: false }],
    tags: [],
    activeEntries: [],
  })
  openWrap.mockClear()
  touch.mockReset().mockResolvedValue(undefined)
})
afterEach(() => vi.restoreAllMocks())

/** 応答の本文と、ログ・コンソールに出たものの全部 */
async function exposed(response: Response): Promise<string> {
  return [await response.text(), JSON.stringify(logs), ...consoles.map((spy) => JSON.stringify(spy.mock.calls))].join("\n")
}

describe("入口の確かめ", () => {
  it.each(["POST", "GET", "DELETE", "OPTIONS"])("止めている間は、正しいトークンの %s でも 404 で、何も読まない", async (method) => {
    const response = await endpoint({ isOn: () => false })(mcpRequest(issued.token, LIST, { method }))
    expect(response.status).toBe(404)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(find).not.toHaveBeenCalled()
    expect(logs).toEqual([])
  })

  it.each(["GET", "HEAD", "PUT", "DELETE", "OPTIONS"])("%s は 405 で断る", async (method) => {
    const response = await endpoint()(mcpRequest(issued.token, LIST, { method }))
    expect(response.status).toBe(405)
    expect(response.headers.get("allow")).toBe("POST")
    expect(find).not.toHaveBeenCalled()
  })

  it("送信元の上限を超えたら、トークンを確かめる前に 429 で断る", async () => {
    const response = await endpoint({ perIp: { check: async () => ({ ok: false, retryAfterSec: 7 }) } })(
      mcpRequest(issued.token, LIST)
    )
    expect(response.status).toBe(429)
    expect(response.headers.get("retry-after")).toBe("7")
    expect(find).not.toHaveBeenCalled()
  })

  it.each<Record<string, string>>([
    { origin: "https://evil.example.com" },
    { origin: "null" },
    { "sec-fetch-site": "cross-site" },
  ])("別のサイトからの要求は、正しいトークンでも断る（%j）", async (headers) => {
    const response = await endpoint()(mcpRequest(issued.token, callTool("list_items"), { headers }))
    expect(response.status).toBe(403)
    expect(read).not.toHaveBeenCalled()
    expect([...response.headers.keys()].filter((key) => key.startsWith("access-control-"))).toEqual([])
  })

  it("自分のオリジンからの要求は通す", async () => {
    const headers = { origin: "https://app.example.com" }
    expect((await endpoint()(mcpRequest(issued.token, LIST, { headers }))).status).toBe(200)
  })

  it("取り消した・期限の切れた・でたらめな・環境や鍵の合わないトークンは、どれも同じ 401 になる", async () => {
    const valid = { ...record }
    const { keySet } = valid
    const other = await prepareMcpToken(USER)
    const answers: string[] = []
    const collect = async (token: string | null, init?: Parameters<typeof mcpRequest>[2]) => {
      const response = await endpoint()(mcpRequest(token, LIST, init))
      answers.push(JSON.stringify([response.status, [...response.headers], await response.text()]))
    }
    for (const change of [
      { id: other.id },
      { expiresAt: NOW },
      { environment: "preview" },
      { proofHash: other.proofHash },
      { sealedWrap: null },
      { keyGeneration: 2 },
      { keySet: null },
      { keySet: { ...keySet!, generation: 2 } },
      { keySet: { ...keySet!, authKeyHash: null } },
      { keySet: { ...keySet!, encryptionStartedAt: null } },
    ]) {
      record = { ...valid, ...change }
      await collect(issued.token)
    }
    record = valid
    await collect(null)
    await collect("smm1.abc")
    await collect(`${issued.token}A`)
    // ログイン中のブラウザの Cookie と、URL のトークンは使わない
    await collect(null, { headers: { cookie: "better-auth.session_token=x" } })
    await collect(null, { url: `https://app.example.com/api/mcp?access_token=${issued.token}` })
    await collect(null, { headers: { authorization: `Basic ${issued.token}` } })
    expect(new Set(answers).size).toBe(1)
    expect(answers[0]).toMatch(/^\[401,/)
    expect(answers[0]).toContain('["www-authenticate","Bearer"]')
    expect(openWrap).not.toHaveBeenCalled()
    expect(touch).not.toHaveBeenCalled()
  })

  it("トークンの上限を超えたら、鍵を開かずに 429 で断る", async () => {
    const check = vi.fn(async () => ({ ok: false, retryAfterSec: 42 }))
    const response = await endpoint({ perToken: { check } })(mcpRequest(issued.token, callTool("list_items")))
    expect(response.status).toBe(429)
    expect(response.headers.get("retry-after")).toBe("42")
    expect(check).toHaveBeenCalledExactlyOnceWith(issued.id)
    expect(openWrap).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
  })

  it("最後に使った日時は、前から 5 分たっていれば書き、書けなくても要求に答える", async () => {
    touch.mockRejectedValue(new Error(SECRET_NAME))
    const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000)
    for (const lastUsedAt of [minutesAgo(4), minutesAgo(6)]) {
      record = { ...record, lastUsedAt }
      expect((await endpoint()(mcpRequest(issued.token, LIST))).status).toBe(200)
    }
    expect(touch).toHaveBeenCalledExactlyOnceWith(issued.id, NOW, minutesAgo(5))
    expect(JSON.stringify(logs)).not.toContain(SECRET_NAME)
  })
})

describe("本文の確かめ", () => {
  it("256KB を超える本文は、Content-Length がなくても 413 で断る", async () => {
    const body = JSON.stringify({ ...LIST, params: { pad: "あ".repeat(90_000) } })
    const response = await endpoint()(mcpRequest(issued.token, body))
    expect(response.status).toBe(413)
  })

  it.each([
    ["壊れた JSON", `{"jsonrpc":"2.0","name":"${SECRET_NAME}`],
    ["空", ""],
    ["まとめ送り", JSON.stringify([callTool("list_items"), callTool("list_items")])],
    ["1 件だけの配列", JSON.stringify([callTool("list_items")])],
  ])("%s は 400 で断り、道具を動かさない", async (_, body) => {
    const response = await endpoint()(mcpRequest(issued.token, body))
    expect(response.status).toBe(400)
    expect(read).not.toHaveBeenCalled()
    expect(await exposed(response)).not.toContain(SECRET_NAME)
  })

  it.each([null, 1, "text", {}, { jsonrpc: "2.0" }, { ...LIST, method: 5 }])(
    "JSON-RPC の形でない %j は、値を返さずに断る",
    async (body) => {
      const response = await endpoint()(mcpRequest(issued.token, JSON.stringify(body)))
      expect(response.status).toBe(400)
      expect(response.headers.get("cache-control")).toBe("no-store")
      expect(read).not.toHaveBeenCalled()
    }
  )
})

const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
  "io.modelcontextprotocol/clientCapabilities": {},
}

/** 2026-07-28 の版の形の要求 */
function modernRequest(method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return mcpRequest(
    issued.token,
    { jsonrpc: "2.0", id: 9, method, params: { ...params, _meta: ENVELOPE } },
    { headers: { "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...headers } }
  )
}

describe("MCP の新旧 2 つの版", () => {
  it.each([
    ["2025-11-25", { mode: "legacy" as const }],
    ["2026-07-28", { mode: { pin: "2026-07-28" } }],
    ["2026-07-28", { mode: "auto" as const }],
  ])("%s の相手が、道具の一覧と list_items を 1 つの JSON で受け取る（%j）", async (version, versionNegotiation) => {
    const types: (string | null)[] = []
    const serve = endpoint()
    const client = new Client({ name: "test", version: "1.0.0" }, { versionNegotiation })
    await client.connect(
      new StreamableHTTPClientTransport(new URL("https://app.example.com/api/mcp"), {
        requestInit: { headers: { authorization: `Bearer ${issued.token}` } },
        fetch: async (url, init) => {
          const response = await serve(new Request(url, init as RequestInit))
          if (response.status === 200) types.push(response.headers.get("content-type"))
          return response
        },
      })
    )
    expect(client.getNegotiatedProtocolVersion()).toBe(version)

    const { tools } = await client.listTools()
    expect(tools.map(({ name }) => name)).toEqual(["list_items"])
    expect(tools[0].annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false })
    // 道具の一覧では鍵を開かない
    expect(openWrap).not.toHaveBeenCalled()

    const result = await client.callTool({ name: "list_items", arguments: {} })
    expect(result.isError).toBeFalsy()
    expect(result.structuredContent).toEqual({
      items: [{ id: ITEM_ID, name: SECRET_NAME, quantity: 2, tags: [], purchased: false, in_active_list: false }],
      unreadable_count: 0,
      next_cursor: null,
    })
    expect(openWrap).toHaveBeenCalledOnce()
    expect(new Set(types)).toEqual(new Set(["application/json"]))
    await client.close()
  })

  it.each(["subscriptions/listen", "events/stream"])("%s は、ストリームを開かず「ない方法」として断る", async (method) => {
    const response = await endpoint()(modernRequest(method, { notifications: { toolsListChanged: true } }))
    const unknown = await endpoint()(modernRequest("no/such"))
    expect(response.status).toBe(unknown.status)
    expect(response.headers.get("content-type")).toBe("application/json")
    expect(await response.json()).toEqual(await unknown.json())

    const legacy = await endpoint()(mcpRequest(issued.token, { jsonrpc: "2.0", id: 9, method, params: {} }))
    expect(legacy.headers.get("content-type")).toBe("application/json")
    expect((await legacy.json()).error.code).toBe(-32601)
  })

  it("知らない版には、使える版を返し、送られた値は日付の形のときだけ返す", async () => {
    for (const [requested, expected] of [
      ["2099-01-01", "2099-01-01"],
      ["himitsu", "unknown"],
    ]) {
      const response = await endpoint()(
        mcpRequest(
          issued.token,
          {
            ...LIST,
            params: { _meta: { ...ENVELOPE, "io.modelcontextprotocol/protocolVersion": requested } },
          },
          { headers: { "mcp-protocol-version": requested, "mcp-method": "tools/list" } }
        )
      )
      expect(response.status).toBe(400)
      expect((await response.json()).error).toEqual({
        code: -32022,
        message: "Unsupported protocol version",
        data: { supported: ["2026-07-28"], requested: expected },
      })
    }
  })

  it.each<[string, Record<string, unknown>, Record<string, string>]>([
    ["引数の形が違う呼び出し", { name: "list_items", arguments: SECRET_NAME }, { "mcp-name": "list_items" }],
    ["ない道具", { name: SECRET_NAME }, {}],
    ["ヘッダと本文の食い違い", { name: "list_items" }, { "mcp-name": "himitsu" }],
  ])("2026-07-28 の版でも、%s のエラーに入力の値が出ない", async (_, params, headers) => {
    const text = await exposed(await endpoint()(modernRequest("tools/call", params, headers)))
    expect(JSON.parse(text.split("\n")[0]).error.message).toMatch(/^(Invalid params|Invalid request|Server error)$/)
    expect(text).not.toContain(SECRET_NAME)
    expect(text).not.toContain("himitsu")
  })
})

describe("道具の呼び出し", () => {
  it("許していない道具は一覧に出ず、ない道具と同じ応答になる。名前はログに残さない", async () => {
    record = { ...record, scopes: [] }
    const list = await (await endpoint()(mcpRequest(issued.token, LIST))).json()
    expect(list.result.tools).toEqual([])
    const hidden = await (await endpoint()(mcpRequest(issued.token, callTool("list_items")))).json()
    const missing = await endpoint()(mcpRequest(issued.token, callTool(SECRET_NAME)))
    const text = await exposed(missing)
    expect(JSON.parse(text.split("\n")[0])).toEqual(hidden)
    expect(hidden.error).toEqual({ code: -32602, message: "Invalid params" })
    expect(text).not.toContain(SECRET_NAME)
    expect(logs.at(-1)).toMatchObject({ tool: "unknown", result: "rpc_error -32602" })
    expect(read).not.toHaveBeenCalled()
  })

  it("成功した呼び出しのログには、名前・ID・トークンを残さない", async () => {
    const response = await endpoint()(mcpRequest(issued.token, callTool("list_items", { query: "ひみつ" })))
    expect(await response.text()).toContain(SECRET_NAME)
    expect(logs).toEqual([{ status: 200, tool: "list_items", result: "ok", ms: expect.any(Number) }])
    for (const spy of consoles) expect(spy).not.toHaveBeenCalled()
  })

  it("別のトークンの包みに差し替えると、失敗して名前は返らない", async () => {
    const other = await prepareMcpToken(USER)
    record = { ...record, sealedWrap: other.wrappedDataKey }
    const response = await endpoint()(mcpRequest(issued.token, callTool("list_items")))
    const text = await exposed(response)
    expect(JSON.parse(text.split("\n")[0]).result.isError).toBe(true)
    expect(text).not.toContain(SECRET_NAME)
    expect(logs.at(-1)).toMatchObject({ result: "internal_error", errorKind: "E2eeCryptoError" })
  })

  it.each<[string, () => unknown, () => void]>([
    ["検証に落ちる入力", () => callTool("list_items", { limit: SECRET_NAME }), () => {}],
    ["知らない項目", () => callTool("list_items", { [SECRET_NAME]: 1 }), () => {}],
    ["引数の形が違う呼び出し", () => callTool("list_items", SECRET_NAME), () => {}],
    ["名前のない呼び出し", () => ({ ...LIST, method: "tools/call", params: { x: SECRET_NAME } }), () => {}],
    ["ない方法", () => ({ ...LIST, method: SECRET_NAME }), () => {}],
    [
      "道具の途中の DB のエラー",
      () => callTool("list_items"),
      () => read.mockRejectedValue(Object.assign(new Error(`Failed query: params: ${SECRET_NAME}`), { params: [SECRET_NAME] })),
    ],
    [
      "トークンを読むときの DB のエラー",
      () => callTool("list_items"),
      () => find.mockImplementation(async (id) => Promise.reject(new Error(`Failed query: ${id} ${issued.token}`))),
    ],
    ["包みを開くときのエラー", () => callTool("list_items"), () => openWrap.mockImplementationOnce(() => { throw new Error(issued.token) })],
  ])("%s でも、応答とログに秘密と入力の値が出ない", async (_, body, arrange) => {
    arrange()
    const response = await endpoint()(mcpRequest(issued.token, body()))
    expect(response.headers.get("cache-control")).toBe("no-store")
    const text = await exposed(response)
    for (const secret of [SECRET_NAME, issued.token, ...issued.secrets, issued.wrappedDataKey]) {
      expect(text).not.toContain(secret)
    }
    expect(logs).toHaveLength(1)
    expect(logs[0].result).not.toBe("ok")
  })

  describe("書く道具", () => {
    const readTargets = vi.fn()
    const push = vi.fn()
    const writer = { push, recordedResults: async () => new Map<string, string>() }
    const noteWrite = vi.fn(async () => {})
    const guardGroup = (_userId: string, groupId: string) => ({ groupId, refuse: async () => null })
    const deps = { reader: { readTargets }, writer, guardGroup, noteWrite }
    const tools = [createListItemsTool({ read }), createAddItemsTool(deps)]
    const ADD = callTool("add_items", { request_id: "request-1", items: [{ name: SECRET_NAME }] })

    beforeEach(() => {
      noteWrite.mockClear()
      readTargets
        .mockReset()
        .mockResolvedValue({ generation: 1, migrated: true, now: NOW, group: null, items: [], tagIds: [], activeEntries: [] })
      push.mockReset().mockImplementation(async (_userId: string, ops: { opId: string }[]) => ({
        results: ops.map(({ opId }) => ({ opId, status: "applied" })),
      }))
    })

    // Scenario: 見るだけのトークンでは書けない
    it("見るだけのトークンには、一覧に出さず、ない道具と同じ応答で断り、回数も数えない", async () => {
      const check = vi.fn(pass.check)
      const serve = endpoint({ tools, writeLimits: [{ check }] })
      const list = await (await serve(mcpRequest(issued.token, LIST))).json()
      expect(list.result.tools.map(({ name }: { name: string }) => name)).toEqual(["list_items"])
      const hidden = await (await serve(mcpRequest(issued.token, ADD))).json()
      const missing = await (await serve(mcpRequest(issued.token, callTool("no_such_tool")))).json()
      expect(hidden).toEqual(missing)
      expect(check).not.toHaveBeenCalled()
      expect(readTargets).not.toHaveBeenCalled()
      expect(push).not.toHaveBeenCalled()
    })

    it("許していれば一覧に出て、書ける。書いた名前は、応答にもログにも出ない", async () => {
      record = { ...record, scopes: ["read", "write"] }
      const serve = endpoint({ tools })
      const list = await (await serve(mcpRequest(issued.token, LIST))).json()
      expect(list.result.tools.map(({ name }: { name: string }) => name)).toEqual(["list_items", "add_items"])
      const text = await exposed(await serve(mcpRequest(issued.token, ADD)))
      expect(JSON.parse(text.split("\n")[0]).result.structuredContent).toEqual({
        items: [{ id: expect.any(String), status: "done" }],
      })
      expect(text).not.toContain(SECRET_NAME)
      expect(logs.at(-1)).toMatchObject({ tool: "add_items", result: "ok" })
    })

    describe("削除", () => {
      const withDelete = [...tools, createDeleteItemsTool(deps)]
      const DELETE = callTool("delete_items", { request_id: "request-1", items: [{ id: ITEM_ID, name: SECRET_NAME }] })

      beforeEach(async () => {
        const name = await encryptValue(issued.valueKey, { table: "items", column: "name", rowId: ITEM_ID }, SECRET_NAME)
        const target = { id: ITEM_ID, name, quantity: 1, memo: null, tagIds: [] }
        readTargets.mockResolvedValue({
          generation: 1,
          migrated: true,
          now: NOW,
          group: null,
          items: [target],
          tagIds: [],
          activeEntries: [],
        })
      })

      it.each([[["read"]], [["read", "write"]]])("%j のトークンでは一覧に出ず、呼んでも消えない", async (scopes) => {
        record = { ...record, scopes }
        const serve = endpoint({ tools: withDelete })
        const list = await (await serve(mcpRequest(issued.token, LIST))).json()
        expect(list.result.tools.map(({ name }: { name: string }) => name)).not.toContain("delete_items")
        const hidden = await (await serve(mcpRequest(issued.token, DELETE))).json()
        expect(hidden).toEqual(await (await serve(mcpRequest(issued.token, callTool("no_such_tool")))).json())
        expect(push).not.toHaveBeenCalled()
        expect(noteWrite).not.toHaveBeenCalled()
      })

      it("「削除」を許していれば消せて、書く道具の回数に数える。名前は応答にもログにも出ない", async () => {
        record = { ...record, scopes: ["read", "delete"] }
        const check = vi.fn(pass.check)
        const serve = endpoint({ tools: withDelete, writeLimits: [{ check }] })
        const list = await (await serve(mcpRequest(issued.token, LIST))).json()
        expect(list.result.tools).toEqual([
          expect.objectContaining({ name: "list_items" }),
          expect.objectContaining({
            name: "delete_items",
            annotations: expect.objectContaining({ destructiveHint: true, readOnlyHint: false }),
          }),
        ])
        const text = await exposed(await serve(mcpRequest(issued.token, DELETE)))
        expect(JSON.parse(text.split("\n")[0]).result.structuredContent).toEqual({ items: [{ id: ITEM_ID, status: "done" }] })
        expect(check).toHaveBeenCalledExactlyOnceWith(USER)
        expect(text).not.toContain(SECRET_NAME)
      })

      it("お知らせを残せないエラーと、名前の違いの応答にも、名前は出ない", async () => {
        record = { ...record, scopes: ["read", "delete"] }
        const serve = endpoint({ tools: withDelete })
        noteWrite.mockRejectedValueOnce(new TypeError(`Failed query: params: ${SECRET_NAME}`))
        const failed = await exposed(await serve(mcpRequest(issued.token, DELETE)))
        const wrong = callTool("delete_items", { request_id: "request-2", items: [{ id: ITEM_ID, name: "違う名前" }] })
        const refused = await exposed(await serve(mcpRequest(issued.token, wrong)))
        expect(logs.map(({ result }) => result)).toEqual(["interrupted", "not_found"])
        expect(failed + refused).not.toMatch(new RegExp(`${SECRET_NAME}|違う名前`))
        expect(push).not.toHaveBeenCalled()
      })
    })

    it("回数の上限は利用者ごとに数え、超えたら鍵を開かずに、待つ秒数を返して断る", async () => {
      record = { ...record, scopes: ["read", "write"] }
      const minute = { check: vi.fn(async () => ({ ok: false, retryAfterSec: 42 })) }
      const day = { check: vi.fn(pass.check) }
      const serve = endpoint({ tools, writeLimits: [minute, day] })
      const { result } = await (await serve(mcpRequest(issued.token, ADD))).json()
      expect(result.isError).toBe(true)
      expect(result.structuredContent).toEqual({
        retry_after_seconds: 42,
        error: { code: "rate_limited", message: expect.stringContaining("42 秒") },
      })
      expect(minute.check).toHaveBeenCalledExactlyOnceWith(USER)
      // 1 分の上限で断った呼び出しは、1 日の分を減らさない
      expect(day.check).not.toHaveBeenCalled()
      expect(openWrap).not.toHaveBeenCalled()
      expect(readTargets).not.toHaveBeenCalled()
      expect(logs.at(-1)).toMatchObject({ result: "rate_limited" })

      // 読む道具は数えない
      await serve(mcpRequest(issued.token, callTool("list_items")))
      expect(minute.check).toHaveBeenCalledTimes(1)
    })

    it("1 日の上限でも断る", async () => {
      record = { ...record, scopes: ["read", "write"] }
      const serve = endpoint({ tools, writeLimits: [pass, { check: async () => ({ ok: false, retryAfterSec: 3600 }) }] })
      const { result } = await (await serve(mcpRequest(issued.token, ADD))).json()
      expect(result.structuredContent).toMatchObject({ retry_after_seconds: 3600 })
      expect(push).not.toHaveBeenCalled()
    })

    it("書く途中のエラーは、種類だけをログに残し、値を応答にもログにも出さない", async () => {
      record = { ...record, scopes: ["read", "write"] }
      push.mockRejectedValue(new TypeError(`Failed query: params: ${SECRET_NAME}`))
      const text = await exposed(await endpoint({ tools })(mcpRequest(issued.token, ADD)))
      expect(JSON.parse(text.split("\n")[0]).result).toMatchObject({
        isError: true,
        structuredContent: { items: [{ status: "pending" }], error: { code: "interrupted" } },
      })
      expect(logs).toMatchObject([{ tool: "add_items", result: "interrupted", errorKind: "TypeError" }])
      for (const secret of [SECRET_NAME, "Failed query", "cause", issued.token, ...issued.secrets]) {
        expect(text).not.toContain(secret)
      }
    })

    it("規則に合わない入力のエラーに、入力の値が出ない", async () => {
      record = { ...record, scopes: ["read", "write"] }
      const body = callTool("add_items", { request_id: "request-1", items: [{ name: SECRET_NAME.repeat(20) }] })
      const text = await exposed(await endpoint({ tools })(mcpRequest(issued.token, body)))
      expect(JSON.parse(text.split("\n")[0]).result.structuredContent.error.message).toContain("items の 1 番目: name")
      expect(text).not.toContain(SECRET_NAME)
      expect(push).not.toHaveBeenCalled()
    })
  })

  describe("グループ", () => {
    const GROUP_ID = "33333333-3333-4333-8333-333333333333"
    const readGroups = vi.fn(async () => ({ generation: 1, migrated: true, groups: [], unavailableCount: 1 }))
    const tools = [createListGroupsTool({ readGroups }), createListItemsTool({ read })]
    const IN_GROUP = callTool("list_items", { group_id: GROUP_ID })
    beforeEach(() => readGroups.mockClear())

    // Scenario: グループを付けないトークンには欄も出ない
    // Scenario: 今あるトークンではグループを使えない
    it("許していないトークンには list_groups も group_id も見せず、付けて呼ばれても何も読まずに断る", async () => {
      record = { ...record, scopes: ["read", "write", "delete"] }
      const serve = endpoint({ tools })
      const listed = await (await serve(mcpRequest(issued.token, LIST))).text()
      expect(JSON.parse(listed).result.tools.map(({ name }: { name: string }) => name)).toEqual(["list_items"])
      expect(listed).not.toMatch(/list_groups|group_id|withGroups/)
      const { result } = await (await serve(mcpRequest(issued.token, IN_GROUP))).json()
      expect(result).toMatchObject({ isError: true, structuredContent: { error: { code: "invalid_input" } } })
      const hidden = await (await serve(mcpRequest(issued.token, callTool("list_groups")))).json()
      expect(hidden).toEqual(await (await serve(mcpRequest(issued.token, callTool("no_such_tool")))).json())
      expect(read).not.toHaveBeenCalled()
      expect(readGroups).not.toHaveBeenCalled()
      expect(openWrap).not.toHaveBeenCalled()
    })

    it("許したトークンには見せる。見る道具なので、書く回数には数えない", async () => {
      record = { ...record, scopes: ["read", "groups"] }
      const check = vi.fn(pass.check)
      const serve = endpoint({ tools, writeLimits: [{ check }] })
      const listed = (await (await serve(mcpRequest(issued.token, LIST))).json()).result.tools
      expect(listed.map(({ name }: { name: string }) => name)).toEqual(["list_groups", "list_items"])
      expect(listed[1].inputSchema.properties).toHaveProperty("group_id")
      const { result } = await (await serve(mcpRequest(issued.token, callTool("list_groups")))).json()
      expect(result.structuredContent).toEqual({ groups: [], unavailable: { group_unavailable: 1, group_key_waiting: 0 } })
      expect(check).not.toHaveBeenCalled()
      expect(openWrap).not.toHaveBeenCalled()
    })

    it("使えないグループを選ぶと、鍵を開かずに断り、応答にもログにもグループの ID を出さない", async () => {
      record = { ...record, scopes: ["read", "groups"] }
      const text = await exposed(await endpoint({ tools })(mcpRequest(issued.token, IN_GROUP)))
      expect(JSON.parse(text.split("\n")[0]).result.structuredContent.error.code).toBe("group_unavailable")
      expect(logs).toMatchObject([{ tool: "list_items", result: "group_unavailable" }])
      expect(text).not.toContain(GROUP_ID)
      expect(text).not.toContain(SECRET_NAME)
      expect(openWrap).not.toHaveBeenCalled()
    })
  })

  it("要求が終わったら、トークンの秘密を 0 で消す", async () => {
    let secret: Uint8Array | undefined
    const authenticator = new McpAuthenticator({
      repository: { find, touch, openWrap },
      environment: "production",
      now: () => NOW,
    })
    const response = await endpoint({
      authenticator: {
        recordUse: (session) => authenticator.recordUse(session),
        async authenticate(header) {
          const session = await authenticator.authenticate(header)
          secret = (session as unknown as { secret: Uint8Array }).secret
          expect(secret.some((byte) => byte !== 0)).toBe(true)
          return session
        },
      },
    })(mcpRequest(issued.token, callTool("list_items")))
    expect(response.status).toBe(200)
    expect(secret!.every((byte) => byte === 0)).toBe(true)
  })
})
