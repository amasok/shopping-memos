// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { decryptValue, encryptValue, type ValueKey } from "@/modules/e2ee/domain/crypto"
import type { E2eeCell } from "@/modules/e2ee/domain/encryptedColumns"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { waitUntilBlocked } from "@/test/dbRace"
import { createE2eeFixture } from "@/test/e2eeDb"
import { callTool, mcpRequest, prepareMcpToken } from "@/test/mcpToken"
import { createNotices } from "@/test/noticesDb"

/**
 * `/api/mcp` の書く道具を、本物の route と同期から DB まで通して確かめる（#304 の段階 2）
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

vi.mock("@/infrastructure/auth/env", () => ({
  resolveAuthEnv: () => ({ trustedOrigins: ["https://app.example.com"] }),
}))

const sent = vi.hoisted(() => ({ statements: 0, close: async () => {} }))
/** アプリの db は、テストでは接続が 1 本で、同時の呼び出しが重ならない。接続を増やし、送った SQL の数も数える */
vi.mock("@/infrastructure/db/drizzle/client", async () => {
  const { default: postgres } = await import("postgres")
  const { drizzle } = await import("drizzle-orm/postgres-js")
  const schema = await import("@/infrastructure/db/drizzle/schema")
  const client = postgres(process.env.DB_TEST_URL!, { max: 5, prepare: false, onnotice: () => {} })
  sent.close = () => client.end()
  return { db: drizzle(client, { schema, logger: { logQuery: () => void sent.statements++ } }) }
})

const DAY = 24 * 60 * 60 * 1000
const SYNC_VERSION = 4
const ALL = ["read", "write", "delete"]

interface ToolResult {
  isError?: boolean
  structuredContent: Record<string, unknown> & { error?: { code: string; message: string } }
}

describe.skipIf(!TEST_DB_URL)("/api/mcp の書く道具（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let eq: typeof import("drizzle-orm").eq
  let POST: typeof import("../route").POST
  let sync: typeof import("@/modules/sync/application/services/SyncPushService").syncPushService
  let pull: import("@/modules/sync/application/services/SyncPullService").SyncPullService
  let fixture: ReturnType<typeof createE2eeFixture>
  let notices: ReturnType<typeof createNotices>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    vi.stubEnv("VERCEL_ENV", "")
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    eq = (await import("drizzle-orm")).eq
    POST = (await import("../route")).POST
    sync = (await import("@/modules/sync/application/services/SyncPushService")).syncPushService
    pull = new (await import("@/modules/sync/application/services/SyncPullService")).SyncPullService()
    fixture = createE2eeFixture(db)
    notices = createNotices(db)
  })

  beforeEach(() => {
    resetRateLimiters()
    vi.stubEnv("MCP_SERVER", "on")
    vi.spyOn(console, "info").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
  })
  afterEach(() => vi.restoreAllMocks())

  afterAll(async () => {
    vi.unstubAllEnvs()
    await fixture?.cleanup()
    await sent.close()
  })

  type Person = Awaited<ReturnType<typeof connected>>

  /** 移行の済んだ人と、使えるトークン。userId と dataKey を渡すと、同じ人の 2 つ目のトークンになる */
  async function connected(scopes = ["read", "write"], same?: { userId: string; dataKey: Uint8Array<ArrayBuffer> }) {
    const userId = same?.userId ?? (await fixture.user("migrated"))
    const dataKey = same?.dataKey ?? crypto.getRandomValues(new Uint8Array(32))
    const prepared = await prepareMcpToken(userId, { dataKey })
    await db.insert(schema.mcpTokens).values({
      id: prepared.id,
      userId,
      name: "Muse",
      proofHash: prepared.proofHash,
      wrappedDataKey: prepared.wrappedDataKey,
      keyGeneration: 1,
      scopes,
      environment: "local",
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + DAY),
    })
    return { ...prepared, userId, dataKey }
  }

  const seal = (key: ValueKey, table: E2eeCell["table"], rowId: string, value: string) =>
    encryptValue(key, { table, column: "name", rowId } as E2eeCell, value)
  const open = ({ valueKey }: Person, table: E2eeCell["table"], row: { id: string; name: string }) =>
    decryptValue(valueKey, { table, column: "name", rowId: row.id } as E2eeCell, row.name)

  async function addItem(
    { userId, valueKey }: { userId: string; valueKey: ValueKey },
    name: string,
    values: Partial<typeof schema.items.$inferInsert> = {}
  ) {
    const id = crypto.randomUUID()
    await db.insert(schema.items).values({ id, userId, name: await seal(valueKey, "items", id, name), ...values })
    return id
  }

  async function call({ token }: { token: string }, tool: string, args: Record<string, unknown>): Promise<ToolResult> {
    const response = await POST(mcpRequest(token, callTool(tool, args)))
    expect(response.status).toBe(200)
    return (await response.json()).result
  }
  const request = () => crypto.randomUUID()

  const itemsOf = (userId: string) => db.select().from(schema.items).where(eq(schema.items.userId, userId))
  const listsOf = (userId: string) => db.select().from(schema.shoppingLists).where(eq(schema.shoppingLists.userId, userId))
  const entriesOf = (userId: string) => db.select().from(schema.listItems).where(eq(schema.listItems.userId, userId))
  /** 書く道具が変えうる行の全部 */
  const snapshot = async (userId: string) =>
    JSON.stringify([await itemsOf(userId), await listsOf(userId), await entriesOf(userId)])

  /** 端末からの操作 */
  const device = (userId: string, op: Record<string, unknown>) =>
    sync.push(
      userId,
      [{ opId: crypto.randomUUID(), clientTime: new Date().toISOString(), ...op } as never],
      SYNC_VERSION
    )

  /** リストの作成の、商品を書く push だけを差し替える（最初の push はリスト） */
  function onEntries(replace: (original: typeof sync.push, ...args: Parameters<typeof sync.push>) => ReturnType<typeof sync.push>) {
    const original = sync.push.bind(sync)
    return vi
      .spyOn(sync, "push")
      .mockImplementationOnce(original)
      .mockImplementationOnce((...args) => replace(original, ...args))
  }

  describe("add_items・update_item", () => {
    // Scenario: 追加した商品が端末に届く
    it("追加した商品が、今の世代の暗号文で端末に届く", async () => {
      const me = await connected()
      const tag = crypto.randomUUID()
      await db.insert(schema.tags).values({ id: tag, userId: me.userId, name: await seal(me.valueKey, "tags", tag, "果物") })
      const { isError, structuredContent } = await call(me, "add_items", {
        request_id: request(),
        items: [{ name: "バナナ", quantity: 3, tag_ids: [tag] }],
      })
      expect(isError).toBeFalsy()
      const { changes } = await pull.pull(me.userId, undefined, SYNC_VERSION)
      expect(changes.items).toHaveLength(1)
      const [item] = changes.items as unknown as { id: string; name: string; quantity: number }[]
      expect(structuredContent.items).toEqual([{ id: item.id, status: "done" }])
      expect(item).toMatchObject({ quantity: 3, tagIds: [tag], groupId: null })
      expect(item.name).toMatch(/^e1\.p1\./)
      expect(await open(me, "items", item)).toBe("バナナ")
      // 操作の記録にも、名前は残らない
      const records = await db.select().from(schema.syncOperations).where(eq(schema.syncOperations.userId, me.userId))
      expect(records).toHaveLength(1)
      expect(JSON.stringify(records)).not.toContain("バナナ")
    })

    // Scenario: 1 件でも規則に合わなければ何も書かない
    it("2 件目の名前が長すぎるか、タグがグループか他人のものなら、1 件も増えない", async () => {
      const [me, other] = [await connected(), await connected()]
      const group = await fixture.group(me.userId)
      const [groupTag, othersTag] = [crypto.randomUUID(), crypto.randomUUID()]
      await db.insert(schema.tags).values([
        { id: groupTag, userId: me.userId, groupId: group, name: "家族" },
        { id: othersTag, userId: other.userId, name: await seal(other.valueKey, "tags", othersTag, "他人") },
      ])
      for (const wrong of [{ name: "ひ".repeat(101) }, { name: "ひみつ", tag_ids: [groupTag] }, { name: "ひみつ", tag_ids: [othersTag] }]) {
        const result = await call(me, "add_items", { request_id: request(), items: [{ name: "卵" }, wrong] })
        expect(result.isError).toBe(true)
        expect(result.structuredContent.error).toMatchObject({ code: "invalid_input", message: expect.stringContaining("2 番目") })
        expect(JSON.stringify(result)).not.toContain("ひ")
      }
      expect(await itemsOf(me.userId)).toEqual([])
    })

    it("更新は端末の新しい変更と同じ規則で書かれ、前の値が返る", async () => {
      const me = await connected()
      const id = await addItem(me, "牛乳", { quantity: 2 })
      const result = await call(me, "update_item", { request_id: request(), id, name: "豆乳", quantity: 5 })
      expect(result.structuredContent).toEqual({ id, status: "done", previous: { name: "牛乳", quantity: 2 } })
      const [row] = await itemsOf(me.userId)
      expect(await open(me, "items", row)).toBe("豆乳")
      expect(row).toMatchObject({ quantity: 5, fieldModifiedAt: { name: expect.any(String), quantity: expect.any(String) } })
    })

    // Scenario: オフラインの古い変更は後からの変更に負ける
    it("端末がオフラインで先に変えた数量は、後から変えたエージェントの数量に負ける", async () => {
      const me = await connected()
      const id = await addItem(me, "牛乳", { quantity: 1 })
      const offlineAt = new Date(Date.now() - 60_000).toISOString()
      await call(me, "update_item", { request_id: request(), id, quantity: 7 })
      const { results } = await device(me.userId, {
        entity: "item",
        entityId: id,
        type: "update",
        patch: { quantity: 3 },
        clientTime: offlineAt,
      })
      expect(results[0].status).toBe("partial")
      expect((await itemsOf(me.userId))[0].quantity).toBe(7)
    })

    // Scenario: 見るだけのトークンでは書けない
    it("見るだけのトークンでは、書く道具が一覧になく、呼んでも増えない", async () => {
      const me = await connected(["read"])
      const list = await POST(mcpRequest(me.token, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }))
      expect((await list.json()).result.tools.map(({ name }: { name: string }) => name)).toEqual(["list_items"])
      const response = await POST(
        mcpRequest(me.token, callTool("add_items", { request_id: request(), items: [{ name: "卵" }] }))
      )
      expect((await response.json()).error).toEqual({ code: -32602, message: "Invalid params" })
      expect(await itemsOf(me.userId)).toEqual([])
    })
  })

  // Scenario: グループと他人の商品には書けない（更新・削除とリストの作成）
  it("グループ・他人・消した・ない商品は、どれも同じ「見つかりません」で断り、何も変わらない", async () => {
    const [me, other] = [await connected(ALL), await connected()]
    const group = await fixture.group(me.userId, other.userId)
    const name = "見本の商品"
    const targets = [
      // 名前も自分の鍵で読めるので、グループの行かどうかだけで断る
      await addItem(me, name, { groupId: group }),
      await addItem(other, name, { groupId: group }),
      await addItem(other, name),
      await addItem(me, name, { deletedAt: new Date() }),
      crypto.randomUUID(),
    ]
    const before = [await snapshot(me.userId), await snapshot(other.userId)]
    for (const [tool, args] of [
      ["update_item", (id: string) => ({ id, quantity: 9 })],
      ["create_shopping_list", (id: string) => ({ name: "西友", item_ids: [id] })],
      ["delete_items", (id: string) => ({ items: [{ id, name }] })],
    ] as const) {
      const answers = []
      for (const id of targets) {
        const result = await call(me, tool, { request_id: request(), ...args(id) })
        expect(result.isError).toBe(true)
        expect(result.structuredContent.error?.code).toBe("not_found")
        answers.push(JSON.stringify(result).replaceAll(id, "ID"))
      }
      expect(new Set(answers).size).toBe(1)
    }
    expect([await snapshot(me.userId), await snapshot(other.userId)]).toEqual(before)
    expect(await notices.of(me.userId)).toEqual([])
  })

  it("平文が混じっている間は、書く道具も断る", async () => {
    const me = await connected(ALL)
    const id = await addItem(me, "卵")
    await db.update(schema.e2eeKeySets).set({ migratedAt: null }).where(eq(schema.e2eeKeySets.userId, me.userId))
    const before = await snapshot(me.userId)
    for (const [tool, args] of [
      ["add_items", { items: [{ name: "牛乳" }] }],
      ["update_item", { id, quantity: 9 }],
      ["delete_items", { items: [{ id, name: "卵" }] }],
      ["create_shopping_list", { name: "西友", item_ids: [id] }],
    ] as const) {
      const result = await call(me, tool, { request_id: request(), ...args })
      expect(result.structuredContent.error?.code).toBe("migration_incomplete")
    }
    expect(await snapshot(me.userId)).toBe(before)
  })

  describe("create_shopping_list", () => {
    // Scenario: 選んだ商品のリストが端末に出る
    it("選んだ商品が未チェックで入った、進行中のリストが端末に届く", async () => {
      const me = await connected()
      const [egg, milk] = [await addItem(me, "卵", { quantity: 2 }), await addItem(me, "牛乳")]
      const { structuredContent } = await call(me, "create_shopping_list", {
        request_id: request(),
        name: "西友",
        item_ids: [egg, milk],
      })
      expect(structuredContent).toMatchObject({ written_count: 2, skipped_item_ids: [] })
      const { changes } = await pull.pull(me.userId, undefined, SYNC_VERSION)
      const [list] = changes.lists as unknown as { id: string; name: string }[]
      expect(changes.lists).toHaveLength(1)
      expect(list).toMatchObject({ id: structuredContent.list_id, status: "in_progress", groupId: null })
      expect(await open(me, "shopping_lists", list)).toBe("西友")
      const entries = changes.listItems as unknown as { id: string; name: string; quantity: number; checked: boolean }[]
      const seen = await Promise.all(
        entries.map(async (entry) => [await open(me, "list_items", entry), entry.quantity, entry.checked])
      )
      expect(seen.sort()).toEqual([
        ["卵", 2, false],
        ["牛乳", 1, false],
      ].sort())
    })

    // Scenario: 使えない商品があればリストを作らない
    it("選んだ商品の 1 つが消えていれば、リストを作らず、その ID を返す", async () => {
      const me = await connected()
      const [egg, gone] = [await addItem(me, "卵"), await addItem(me, "牛乳", { deletedAt: new Date() })]
      const result = await call(me, "create_shopping_list", { request_id: request(), name: "西友", item_ids: [egg, gone] })
      expect(result.structuredContent).toMatchObject({ error: { code: "not_found" }, not_found_ids: [gone] })
      expect(await listsOf(me.userId)).toEqual([])
    })

    // Scenario: 途中で止まったリストの作成を続けられる
    it("3 件のうち 1 件で止まっても、呼び直すと、1 つのリストに 3 件がそろう", async () => {
      const me = await connected()
      const ids = [await addItem(me, "卵"), await addItem(me, "牛乳"), await addItem(me, "豆乳")]
      onEntries(async (original, userId, ops, version) => {
        await original(userId, ops.slice(0, 1), version)
        throw new Error("connection lost")
      })
      const args = { request_id: request(), name: "西友", item_ids: ids }
      const first = await call(me, "create_shopping_list", args)
      expect(first.isError).toBe(true)
      expect(first.structuredContent).toMatchObject({
        error: { code: "interrupted" },
        written_count: 1,
        pending_item_ids: ids.slice(1),
      })
      expect(await entriesOf(me.userId)).toHaveLength(1)

      const second = await call(me, "create_shopping_list", args)
      expect(second.isError).toBeFalsy()
      expect(second.structuredContent).toMatchObject({ list_id: first.structuredContent.list_id, written_count: 3 })
      expect(await listsOf(me.userId)).toHaveLength(1)
      expect(await entriesOf(me.userId)).toHaveLength(3)
    })

    // Scenario: 断られた操作は呼び直しても済みと返らない
    it("途中で端末がリストを消したら、失敗と書けなかった商品を返し、呼び直しても済みにならない", async () => {
      const me = await connected()
      const ids = [await addItem(me, "卵"), await addItem(me, "牛乳"), await addItem(me, "豆乳")]
      onEntries(async (original, userId, ops, version) => {
        const first = await original(userId, ops.slice(0, 1), version)
        const [list] = await listsOf(userId)
        await original(
          userId,
          [{ opId: crypto.randomUUID(), entity: "list", entityId: list.id, type: "delete", clientTime: new Date().toISOString() } as never],
          version
        )
        const rest = await original(userId, ops.slice(1), version)
        return { ...rest, results: [...first.results, ...rest.results] }
      })
      const args = { request_id: request(), name: "西友", item_ids: ids }
      for (let i = 0; i < 2; i++) {
        const { isError, structuredContent } = await call(me, "create_shopping_list", args)
        expect(isError).toBe(true)
        expect(structuredContent).toMatchObject({
          error: { code: "rejected", message: expect.stringContaining("新しい request_id") },
          written_count: 1,
          failed_items: ids.slice(1).map((id) => ({ id, reason: expect.any(String) })),
        })
      }
      expect((await entriesOf(me.userId)).length).toBeLessThanOrEqual(1)
    })
  })

  describe("delete_items", () => {
    const remainingOf = async (userId: string) =>
      (await itemsOf(userId)).filter(({ deletedAt }) => deletedAt === null).map(({ id }) => id)

    it("消した商品が端末に届き、記録にもお知らせにも名前は残らない", async () => {
      const me = await connected(ALL)
      const [egg, milk] = [await addItem(me, "卵"), await addItem(me, "牛乳")]
      const result = await call(me, "delete_items", { request_id: request(), items: [{ id: egg, name: "卵" }] })
      expect(result.isError).toBeFalsy()
      expect(result.structuredContent).toEqual({ items: [{ id: egg, status: "done" }] })
      expect(await remainingOf(me.userId)).toEqual([milk])
      const { changes } = await pull.pull(me.userId, undefined, SYNC_VERSION)
      const pulled = changes.items as unknown as { id: string; deletedAt: Date | null }[]
      expect(pulled.filter(({ deletedAt }) => deletedAt !== null).map(({ id }) => id)).toEqual([egg])
      const records = await db.select().from(schema.syncOperations).where(eq(schema.syncOperations.userId, me.userId))
      expect(records).toHaveLength(1)
      expect(JSON.stringify([records, await notices.of(me.userId)])).not.toContain("卵")
    })

    // Scenario: 名前が合わなければ消さない
    it("2 件のうち 1 件の名前が違えば、2 件とも残り、お知らせも残らない", async () => {
      const me = await connected(ALL)
      const [egg, milk] = [await addItem(me, "卵"), await addItem(me, "牛乳")]
      const before = await snapshot(me.userId)
      const result = await call(me, "delete_items", {
        request_id: request(),
        items: [
          { id: egg, name: "卵" },
          { id: milk, name: "豆乳" },
        ],
      })
      expect(result).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "not_found" }, not_found_ids: [milk] },
      })
      expect(await snapshot(me.userId)).toBe(before)
      expect(await notices.of(me.userId)).toEqual([])
    })

    // Scenario: 済んだ削除の呼び直しは済みと返る
    it("消し終わった要求を呼び直すと済みと返り、お知らせを見た後でも増えない", async () => {
      const me = await connected(ALL)
      const items = [
        { id: await addItem(me, "卵"), name: "卵" },
        { id: await addItem(me, "牛乳"), name: "牛乳" },
      ]
      const args = { request_id: request(), items }
      const first = await call(me, "delete_items", args)
      expect(first.isError).toBeFalsy()
      expect(await remainingOf(me.userId)).toEqual([])
      await notices.markAllRead(me.userId)
      expect(await call(me, "delete_items", args)).toEqual(first)
      expect(await notices.kindsOf(me.userId)).toEqual(["mcp_items_deleted"])
    })

    it("同じ要求が同時に 2 つ来ても、2 つとも済みと返り、お知らせは 1 行だけ", async () => {
      const me = await connected(ALL)
      const args = { request_id: request(), items: [{ id: await addItem(me, "卵"), name: "卵" }] }
      let both: Promise<ToolResult[]> | undefined
      await db.transaction(async (tx) => {
        await tx.select().from(schema.e2eeKeySets).where(eq(schema.e2eeKeySets.userId, me.userId)).for("update")
        const running = [call(me, "delete_items", args), call(me, "delete_items", args)]
        both = Promise.all(running)
        both.catch(() => {})
        await waitUntilBlocked(running)
      })
      const [first, second] = await both!
      expect(first.isError).toBeFalsy()
      expect(second).toEqual(first)
      expect(await notices.kindsOf(me.userId)).toEqual(["mcp_items_deleted"])
    })

    // Scenario: 削除はお知らせに 1 行で残る
    it("お知らせを見ない間に 3 回に分けて消しても、1 行だけ並ぶ", async () => {
      const me = await connected(ALL)
      for (const name of ["卵", "牛乳", "豆乳"]) {
        const result = await call(me, "delete_items", {
          request_id: request(),
          items: [{ id: await addItem(me, name), name }],
        })
        expect(result.isError).toBeFalsy()
      }
      const rows = await notices.of(me.userId)
      expect(rows).toMatchObject([{ kind: "mcp_items_deleted", groupId: "", itemCount: 3, readAt: null }])
      expect(JSON.stringify(rows)).not.toMatch(/卵|牛乳|豆乳/)
    })

    /** 商品を選んで、進行中のリストを作る */
    async function listed(me: Person, itemIds: string[]) {
      const { structuredContent } = await call(me, "create_shopping_list", {
        request_id: request(),
        name: "西友",
        item_ids: itemIds,
      })
      const listId = structuredContent.list_id as string
      expect(structuredContent).toMatchObject({ written_count: itemIds.length })
      await db.delete(schema.notifications).where(eq(schema.notifications.userId, me.userId))
      return listId
    }

    // Scenario: 進行中のリストに入っている商品は消せない
    it("進行中のリストに入っている卵と、入っていない牛乳を一緒に消そうとしても、2 件とも残り、お知らせもできない", async () => {
      const me = await connected(ALL)
      const [egg, milk] = [await addItem(me, "卵"), await addItem(me, "牛乳")]
      await listed(me, [egg])
      const before = await snapshot(me.userId)
      const result = await call(me, "delete_items", {
        request_id: request(),
        items: [
          { id: egg, name: "卵" },
          { id: milk, name: "牛乳" },
        ],
      })
      expect(result).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "in_active_list" }, in_active_list_ids: [egg] },
      })
      expect(await snapshot(me.userId)).toBe(before)
      expect(await notices.of(me.userId)).toEqual([])
    })

    // Scenario: 買い終えたリストの商品は消せる
    it.each<[string, Partial<typeof schema.shoppingLists.$inferInsert>]>([
      ["買い終えた", { status: "completed", purchasedAt: new Date() }],
      ["消した", { deletedAt: new Date() }],
    ])("%sリストにだけある商品は消せる", async (_, values) => {
      const me = await connected(ALL)
      const egg = await addItem(me, "卵")
      const listId = await listed(me, [egg])
      await db.update(schema.shoppingLists).set(values).where(eq(schema.shoppingLists.id, listId))
      const result = await call(me, "delete_items", { request_id: request(), items: [{ id: egg, name: "卵" }] })
      expect(result.isError).toBeFalsy()
      expect(await remainingOf(me.userId)).toEqual([])
    })

    it("進行中のリストの商品が 5000 件までは確かめて消し、超えたら確かめられないので消さない", async () => {
      const me = await connected(ALL)
      const [egg, milk, soy] = [await addItem(me, "卵"), await addItem(me, "牛乳"), await addItem(me, "豆乳")]
      const listId = await listed(me, [soy])
      const [entry] = await entriesOf(me.userId)
      const fill = (count: number) =>
        db.insert(schema.listItems).values(Array.from({ length: count }, () => ({ ...entry, id: crypto.randomUUID() })))
      for (const count of [2500, 2499]) await fill(count)
      const atLimit = await call(me, "delete_items", { request_id: request(), items: [{ id: egg, name: "卵" }] })
      expect(atLimit.isError).toBeFalsy()
      await fill(1)
      const over = await call(me, "delete_items", { request_id: request(), items: [{ id: milk, name: "牛乳" }] })
      expect(over).toMatchObject({ isError: true, structuredContent: { error: { code: "active_lists_too_large" } } })
      expect((await remainingOf(me.userId)).sort()).toEqual([milk, soy].sort())
      await db.delete(schema.shoppingLists).where(eq(schema.shoppingLists.id, listId))
    })

    it("ほかの人とグループの進行中のリストに同じ名前の商品があっても、消せる", async () => {
      const [me, other] = [await connected(ALL), await connected(ALL)]
      await listed(other, [await addItem(other, "卵")])
      const group = await fixture.group(me.userId)
      const listId = await listed(me, [await addItem(me, "卵")])
      await db.update(schema.shoppingLists).set({ groupId: group }).where(eq(schema.shoppingLists.id, listId))
      const egg = await addItem(me, "卵")
      const result = await call(me, "delete_items", { request_id: request(), items: [{ id: egg, name: "卵" }] })
      expect(result.isError).toBeFalsy()
      expect(await remainingOf(me.userId)).not.toContain(egg)
    })

    it.each([[["read"]], [["read", "write"]]])("%j のトークンでは、一覧に出ず、呼んでも消えない", async (scopes) => {
      const me = await connected(scopes)
      const egg = await addItem(me, "卵")
      const list = await POST(mcpRequest(me.token, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }))
      expect((await list.json()).result.tools.map(({ name }: { name: string }) => name)).not.toContain("delete_items")
      const response = await POST(
        mcpRequest(me.token, callTool("delete_items", { request_id: request(), items: [{ id: egg, name: "卵" }] }))
      )
      expect((await response.json()).error).toEqual({ code: -32602, message: "Invalid params" })
      expect(await remainingOf(me.userId)).toEqual([egg])
      expect(await notices.of(me.userId)).toEqual([])
    })
  })

  describe("書いたことのお知らせ（#433）", () => {
    const countsOf = async (userId: string) =>
      Object.fromEntries((await notices.of(userId)).map(({ kind, itemCount }) => [kind, itemCount]))

    // Scenario: 操作の種類ごとに別の行になる
    it("追加・変更・リストの作成を、種類ごとの行に、件数だけを付けて残す", async () => {
      const me = await connected()
      const ids = [await addItem(me, "卵"), await addItem(me, "牛乳"), await addItem(me, "豆乳")]
      await call(me, "add_items", { request_id: request(), items: [{ name: "バナナ" }] })
      await call(me, "update_item", { request_id: request(), id: ids[0], quantity: 5 })
      await call(me, "create_shopping_list", { request_id: request(), name: "西友", item_ids: ids })
      const rows = await notices.of(me.userId)
      expect(rows).toHaveLength(3)
      expect(await countsOf(me.userId)).toEqual({ mcp_items_added: 1, mcp_items_updated: 1, mcp_list_created: 1 })
      expect(JSON.stringify(rows)).not.toMatch(/卵|牛乳|豆乳|バナナ|西友/)
    })

    // Scenario: 追加の件数がまとまる
    it("見ない間に 10 件と 2 件を追加すると、1 行で 12 件になる", async () => {
      const me = await connected()
      for (const count of [10, 2]) {
        const items = Array.from({ length: count }, (_, i) => ({ name: `商品${i}` }))
        expect((await call(me, "add_items", { request_id: request(), items })).isError).toBeFalsy()
      }
      expect(await notices.of(me.userId)).toMatchObject([{ kind: "mcp_items_added", itemCount: 12, readAt: null }])
    })

    // Scenario: 見ただけと断られた入力では残らない
    it("一覧を取ったときと、使えない商品のリストの作成を断ったときは残さない", async () => {
      const me = await connected()
      const egg = await addItem(me, "卵")
      expect((await call(me, "list_items", {})).isError).toBeFalsy()
      const refused = await call(me, "create_shopping_list", {
        request_id: request(),
        name: "西友",
        item_ids: [egg, crypto.randomUUID()],
      })
      expect(refused.isError).toBe(true)
      expect(await notices.of(me.userId)).toEqual([])
    })

    // Scenario: 呼び直しで件数は増えない
    it("済んだ追加・変更・リストの作成を呼び直しても、行も件数も日時も変わらない", async () => {
      const me = await connected()
      const egg = await addItem(me, "卵")
      const calls = [
        ["add_items", { request_id: request(), items: [{ name: "バナナ" }, { name: "牛乳" }] }],
        ["update_item", { request_id: request(), id: egg, quantity: 5 }],
        ["create_shopping_list", { request_id: request(), name: "西友", item_ids: [egg] }],
      ] as const
      for (const [tool, args] of calls) await call(me, tool, args)
      const before = await notices.of(me.userId)
      expect(before).toHaveLength(3)
      for (const [tool, args] of calls) expect((await call(me, tool, args)).isError).toBeFalsy()
      expect(await notices.of(me.userId)).toEqual(before)
    })

    // Scenario: 残せなければ書かない
    it("お知らせを残せなければ、商品は増えず、呼び直しを案内する。呼び直すと書ける", async () => {
      const me = await connected()
      const notice = await import("@/modules/notifications/infrastructure/runWithNotices")
      const failing = vi.spyOn(notice, "runWithNotices").mockRejectedValueOnce(new Error("notifications"))
      const args = { request_id: request(), items: [{ name: "卵" }] }
      const first = await call(me, "add_items", args)
      expect(failing).toHaveBeenCalledTimes(1)
      expect(first).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "interrupted", message: expect.stringContaining("同じ request_id") } },
      })
      expect(await itemsOf(me.userId)).toEqual([])
      expect(await notices.of(me.userId)).toEqual([])
      expect((await call(me, "add_items", args)).isError).toBeFalsy()
      expect(await itemsOf(me.userId)).toHaveLength(1)
    })
  })

  // Scenario: 書き込みの途中で鍵が作り直されても古い鍵の値は入らない
  describe("書く途中の鍵の作り直し", () => {
    async function reset(userId: string) {
      const { DrizzleKeySetRepository } = await import("@/modules/e2ee/infrastructure/DrizzleKeySetRepository")
      await new DrizzleKeySetRepository(db).withLock(userId, { create: false }, (locked) =>
        locked.executeReset(2, new Date())
      )
    }
    async function expectNothingLeft({ userId, token }: Person) {
      expect(await snapshot(userId)).toBe(JSON.stringify([[], [], []]))
      expect((await POST(mcpRequest(token, callTool("list_items")))).status).toBe(401)
    }

    it("リストを書いた後に作り直されたら、残りの商品は断られ、古い鍵の値は残らない", async () => {
      const me = await connected()
      const ids = [await addItem(me, "卵"), await addItem(me, "牛乳"), await addItem(me, "豆乳")]
      const before: number[] = []
      onEntries(async (original, userId, ops, version) => {
        const first = await original(userId, ops.slice(0, 1), version)
        before.push((await listsOf(userId)).length, (await entriesOf(userId)).length)
        await reset(userId)
        const rest = await original(userId, ops.slice(1), version)
        return { ...rest, results: [...first.results, ...rest.results] }
      })
      const listed = await call(me, "create_shopping_list", { request_id: request(), name: "西友", item_ids: ids })
      // 作り直しの前に、リストと 1 件目は書けていた
      expect(before).toEqual([1, 1])
      expect(listed).toMatchObject({
        isError: true,
        structuredContent: { failed_items: ids.slice(1).map((id) => ({ id, reason: expect.any(String) })) },
      })
      await expectNothingLeft(me)
    })

    it("商品を書く直前に作り直されたら、断られ、古い鍵の値は残らない", async () => {
      const me = await connected()
      const original = sync.push.bind(sync)
      vi.spyOn(sync, "push").mockImplementationOnce(async (...args) => {
        await reset(me.userId)
        return original(...args)
      })
      const added = await call(me, "add_items", { request_id: request(), items: [{ name: "卵" }] })
      expect(added).toMatchObject({ isError: true, structuredContent: { items: [{ status: "failed" }] } })
      await expectNothingLeft(me)
    })
  })

  // Scenario: 同じ要求の呼び直しで商品は増えない
  describe("同じ要求の呼び直し", () => {
    it("続けて 2 回呼んでも、1 組だけで、同じ ID が返る", async () => {
      const me = await connected()
      const args = { request_id: request(), items: [{ name: "卵" }, { name: "牛乳" }] }
      const first = await call(me, "add_items", args)
      expect(await call(me, "add_items", args)).toEqual(first)
      expect(await itemsOf(me.userId)).toHaveLength(2)
    })

    it("同時に 2 回呼んでも、1 組だけで、同じ ID が返る", async () => {
      const me = await connected()
      const args = { request_id: request(), items: [{ name: "卵" }, { name: "牛乳" }] }
      let both: Promise<ToolResult[]> | undefined
      await db.transaction(async (tx) => {
        await tx.select().from(schema.e2eeKeySets).where(eq(schema.e2eeKeySets.userId, me.userId)).for("update")
        const running = [call(me, "add_items", args), call(me, "add_items", args)]
        both = Promise.all(running)
        both.catch(() => {})
        // 2 つとも、記録がないことを見た後で、書く前のロックを待つ
        await waitUntilBlocked(running)
      })
      const [first, second] = await both!
      expect(first.isError).toBeFalsy()
      expect(second).toEqual(first)
      expect(await itemsOf(me.userId)).toHaveLength(2)
    })

    it("別のトークンか別の入力なら、同じ request_id でも別の要求になる", async () => {
      const me = await connected()
      const second = await connected(["read", "write"], me)
      const args = { request_id: request(), items: [{ name: "卵" }] }
      await call(me, "add_items", args)
      await call(second, "add_items", args)
      await call(me, "add_items", { ...args, items: [{ name: "牛乳" }] })
      expect(await itemsOf(me.userId)).toHaveLength(3)
    })
  })

  // Scenario: 書く道具の上限はトークンを替えても同じ人で数える
  it("2 つのトークンを合わせて 1 分に 21 回目の書く呼び出しは、何も書かずに待つ秒数を返す", async () => {
    // 数えている間に窓が明けないように、時計を止める
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() })
    try {
      const me = await connected()
      const tokens = [me, await connected(["read", "write"], me)]
      const add = (i: number) =>
        call(tokens[i % 2], "add_items", { request_id: `request-${i}`, items: [{ name: `商品${i}` }] })
      for (let i = 0; i < 20; i++) expect((await add(i)).isError).toBeFalsy()
      for (const i of [20, 21]) {
        const { isError, structuredContent } = await add(i)
        expect(isError).toBe(true)
        expect(structuredContent.error?.code).toBe("rate_limited")
        expect(structuredContent.retry_after_seconds).toBeGreaterThan(0)
      }
      expect(await itemsOf(me.userId)).toHaveLength(20)
    } finally {
      vi.useRealTimers()
    }
  })

  /**
   * 上限の 100 件の作成が、関数の 60 秒に収まるか。手元と CI の DB は近いので、時間だけでは本番のことが分からない。
   * DB との往復の数をログに出し、本番の 1 往復の時間を掛けて見積もれるようにする
   */
  it("100 件のリストを作れて、1 件あたりの SQL の数が増えすぎない", { timeout: 60_000 }, async () => {
    const me = await connected()
    const ids = Array.from({ length: 100 }, () => crypto.randomUUID())
    const tag = crypto.randomUUID()
    await db.insert(schema.tags).values({ id: tag, userId: me.userId, name: await seal(me.valueKey, "tags", tag, "食品") })
    const rows = await Promise.all(
      ids.map(async (id, i) => ({ id, userId: me.userId, name: await seal(me.valueKey, "items", id, `商品${i}`) }))
    )
    await db.insert(schema.items).values(rows)
    await db.insert(schema.itemTags).values(ids.map((itemId) => ({ itemId, tagId: tag })))

    sent.statements = 0
    const startedAt = performance.now()
    const result = await call(me, "create_shopping_list", { request_id: request(), name: "西友", item_ids: ids })
    const ms = Math.round(performance.now() - startedAt)
    const { statements } = sent
    expect(result.structuredContent).toMatchObject({ written_count: 100 })
    // トランザクションの BEGIN と COMMIT は数に入らないので、分けて書く
    console.log(`[#304] 100 件のリストの作成: SQL ${statements} 回と、101 個の書くトランザクションの BEGIN・COMMIT。${ms} ミリ秒`)
    expect(statements / 101).toBeLessThan(15)
  })
})
