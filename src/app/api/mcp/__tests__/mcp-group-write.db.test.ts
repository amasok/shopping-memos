// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { rawEncryptedValue } from "@/infrastructure/db/drizzle/encryptedText"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { decryptValue, encryptValue, generateGroupKey, importGroupValueKey, type GroupKey } from "@/modules/e2ee/domain/crypto"
import { deletedNamesCell, type E2eeCell } from "@/modules/e2ee/domain/encryptedColumns"
import { parseAgentActivities } from "@/modules/notifications/domain/agentActivity"
import { waitUntilBlocked } from "@/test/dbRace"
import { createE2eeFixture } from "@/test/e2eeDb"
import { groupValue } from "@/test/groupKeyDevice"
import { createMcpGroups, e2eeCell as cell, type McpMember } from "@/test/mcpGroups"
import { callTool, mcpRequest } from "@/test/mcpToken"
import { createNotices } from "@/test/noticesDb"

/**
 * グループの商品に書く道具（#428 の段階 3）を、本物の route と同期から DB まで通して確かめる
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

const connection = vi.hoisted(() => ({ close: async () => {} }))
/** アプリの db は、テストでは接続が 1 本で、同時の呼び出しが重ならないので、接続を増やす */
vi.mock("@/infrastructure/db/drizzle/client", async () => {
  const { default: postgres } = await import("postgres")
  const { drizzle } = await import("drizzle-orm/postgres-js")
  const schema = await import("@/infrastructure/db/drizzle/schema")
  const client = postgres(process.env.DB_TEST_URL!, { max: 5, prepare: false, onnotice: () => {} })
  connection.close = () => client.end()
  return { db: drizzle(client, { schema }) }
})

const SYNC_VERSION = 4
const ALL = ["read", "write", "delete", "groups"]

interface ToolResult {
  isError?: boolean
  structuredContent: Record<string, unknown> & { error?: { code: string; message: string } }
}

describe.skipIf(!TEST_DB_URL)("/api/mcp のグループに書く道具（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let eq: typeof import("drizzle-orm").eq
  let POST: typeof import("../route").POST
  let sync: typeof import("@/modules/sync/application/services/SyncPushService").syncPushService
  let pull: import("@/modules/sync/application/services/SyncPullService").SyncPullService
  let fixture: ReturnType<typeof createE2eeFixture>
  let groups: ReturnType<typeof createMcpGroups>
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
    groups = createMcpGroups(db, fixture)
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
    await groups?.cleanup()
    await fixture?.cleanup()
    await connection.close()
  })

  async function call({ token }: McpMember, tool: string, args: Record<string, unknown>): Promise<ToolResult> {
    const response = await POST(mcpRequest(token, callTool(tool, { request_id: crypto.randomUUID(), ...args })))
    expect(response.status).toBe(200)
    return (await response.json()).result
  }
  const codeOf = ({ structuredContent }: ToolResult) => structuredContent.error?.code
  const setGroup = (groupId: string, values: Partial<typeof schema.groups.$inferInsert>) =>
    db.update(schema.groups).set(values).where(eq(schema.groups.id, groupId))
  const allowDelete = (groupId: string) => setGroup(groupId, { agentsDeleteAllowedAt: new Date() })

  /** 2 人のグループ。1 人目がオーナー */
  async function home() {
    const [owner, partner] = [await groups.member(ALL), await groups.member(ALL)]
    return { owner, partner, ...(await groups.usableGroup("わが家", owner, partner)) }
  }
  const itemsIn = (groupId: string) => db.select().from(schema.items).where(eq(schema.items.groupId, groupId))
  const liveIn = async (groupId: string) => (await itemsIn(groupId)).filter(({ deletedAt }) => !deletedAt).map(({ id }) => id)
  const listsIn = (groupId: string) => db.select().from(schema.shoppingLists).where(eq(schema.shoppingLists.groupId, groupId))
  const operationsOf = ({ userId }: McpMember) =>
    db.select().from(schema.syncOperations).where(eq(schema.syncOperations.userId, userId))
  const open = async (key: GroupKey, at: E2eeCell, value: string) => decryptValue(await importGroupValueKey(key), at, value)
  /** 書く道具が変えうる、グループと人の行の全部 */
  const snapshot = async (groupIds: string[], members: McpMember[]) =>
    JSON.stringify([
      await Promise.all(groupIds.flatMap((groupId) => [itemsIn(groupId), listsIn(groupId)])),
      await Promise.all(
        members.map(({ userId }) => db.select().from(schema.items).where(eq(schema.items.userId, userId)))
      ),
    ])

  async function addPersonalItem({ userId, valueKey }: McpMember, name: string) {
    const id = crypto.randomUUID()
    await db.insert(schema.items).values({ id, userId, name: await encryptValue(valueKey, cell("items", id), name) })
    return id
  }
  /** 進行中のリストに 1 件入れる。name は、list_items の値そのもの（id を渡すと作る） */
  async function addEntry({ userId }: McpMember, key: GroupKey, name: (id: string) => Promise<string>) {
    const [listId, id] = [crypto.randomUUID(), crypto.randomUUID()]
    const { groupId } = key
    const listName = await groupValue(key, cell("shopping_lists", listId), "リスト")
    await db.insert(schema.shoppingLists).values({ id: listId, userId, groupId, name: listName })
    await db.insert(schema.listItems).values({ id, listId, userId, groupId, name: await name(id) })
  }

  // Scenario: 足した商品がメンバーの端末に届く
  it("足した商品が、グループの今の鍵の暗号文で、ほかのメンバーの端末に届く", async () => {
    const { owner, partner, groupId, key } = await home()
    const next = generateGroupKey(groupId, 2)
    await groups.putKey(next, key, [owner, partner])
    const result = await call(partner, "add_items", { group_id: groupId, items: [{ name: "バナナ", quantity: 3 }] })
    expect(result.isError).toBeFalsy()

    const { changes } = await pull.pull(owner.userId, undefined, SYNC_VERSION)
    const [item] = changes.items as unknown as { id: string; name: string }[]
    expect(changes.items).toHaveLength(1)
    expect(item).toMatchObject({ groupId, quantity: 3 })
    expect(result.structuredContent).toEqual({ items: [{ id: item.id, status: "done" }] })
    expect(await open(next, cell("items", item.id), item.name)).toBe("バナナ")

    // DB の値は、サーバーの鍵の暗号文の中に、グループの今の鍵の暗号文がある
    const [{ raw }] = await db
      .select({ raw: rawEncryptedValue(schema.items.name) })
      .from(schema.items)
      .where(eq(schema.items.id, item.id))
    expect(raw).toMatch(/^s1\./)
    expect((await itemsIn(groupId))[0].name).toMatch(new RegExp(`^e1\\.g${next.keyId}\\.`))
    // 操作の記録にも、名前は残らない
    const operations = await operationsOf(partner)
    expect(operations).toHaveLength(1)
    expect(JSON.stringify(operations)).not.toContain("バナナ")
  })

  it("ほかのメンバーの商品も変えられ、選んだ商品のリストが、同じグループにできる", async () => {
    const { owner, partner, groupId, key } = await home()
    const id = await groups.addItem(owner, key, "牛乳")
    expect((await call(partner, "update_item", { group_id: groupId, id, name: "豆乳" })).structuredContent).toEqual({
      id,
      status: "done",
      previous: { name: "牛乳" },
    })
    const made = await call(partner, "create_shopping_list", { group_id: groupId, name: "西友", item_ids: [id] })
    expect(made.structuredContent).toMatchObject({ written_count: 1 })
    const { changes } = await pull.pull(owner.userId, undefined, SYNC_VERSION)
    const [list] = changes.lists as unknown as { id: string; name: string; groupId: string }[]
    expect(list).toMatchObject({ id: made.structuredContent.list_id, groupId, status: "in_progress" })
    expect(await open(key, cell("shopping_lists", list.id), list.name)).toBe("西友")
    const [entry] = changes.listItems as unknown as { id: string; name: string }[]
    expect(await open(key, cell("list_items", entry.id), entry.name)).toBe("豆乳")
  })

  // Scenario: グループと個人は混ぜられない
  it("グループを選んで個人・別のグループ・ない商品を渡すと、同じ「見つかりません」で断り、何も変わらない", async () => {
    const { owner, partner, groupId, key } = await home()
    const parents = await groups.usableGroup("実家", partner, owner)
    await allowDelete(groupId)
    await allowDelete(parents.groupId)
    const own = await groups.addItem(partner, key, "卵")
    const targets = [
      await addPersonalItem(partner, "卵"),
      await groups.addItem(partner, parents.key, "卵"),
      crypto.randomUUID(),
    ]
    const before = await snapshot([groupId, parents.groupId], [owner, partner])
    for (const [tool, args] of [
      ["update_item", (id: string) => ({ id, quantity: 9 })],
      ["create_shopping_list", (id: string) => ({ name: "西友", item_ids: [own, id] })],
      ["delete_items", (id: string) => ({ items: [{ id: own, name: "卵" }, { id, name: "卵" }] })],
    ] as const) {
      const answers: string[] = []
      for (const id of targets) {
        const result = await call(partner, tool, { group_id: groupId, ...args(id) })
        expect(codeOf(result)).toBe("not_found")
        answers.push(JSON.stringify(result).replaceAll(id, "ID"))
      }
      expect(new Set(answers).size).toBe(1)
    }
    expect(await snapshot([groupId, parents.groupId], [owner, partner])).toBe(before)
  })

  // Scenario: グループを省くと、グループと他人の商品には書けない
  it("グループを省いて、使えるグループの商品と他人の商品を渡すと、同じ「見つかりません」で断り、何も変わらない", async () => {
    const { owner, partner, groupId, key } = await home()
    await allowDelete(groupId)
    const targets = [
      await groups.addItem(partner, key, "卵"),
      await groups.addItem(owner, key, "卵"),
      await addPersonalItem(owner, "卵"),
      crypto.randomUUID(),
    ]
    const before = await snapshot([groupId], [owner, partner])
    for (const [tool, args] of [
      ["update_item", (id: string) => ({ id, quantity: 9 })],
      ["create_shopping_list", (id: string) => ({ name: "西友", item_ids: [id] })],
      ["delete_items", (id: string) => ({ items: [{ id, name: "卵" }] })],
    ] as const) {
      const answers: string[] = []
      for (const id of targets) {
        const result = await call(partner, tool, args(id))
        expect(codeOf(result)).toBe("not_found")
        answers.push(JSON.stringify(result).replaceAll(id, "ID"))
      }
      expect(new Set(answers).size).toBe(1)
    }
    expect(await snapshot([groupId], [owner, partner])).toBe(before)
  })

  it("足す商品に、個人か別のグループのタグは付けられない", async () => {
    const { owner, partner, groupId } = await home()
    const parents = await groups.usableGroup("実家", partner, owner)
    const [ownTag, otherTag] = [crypto.randomUUID(), crypto.randomUUID()]
    await db.insert(schema.tags).values([
      { id: ownTag, userId: partner.userId, name: await encryptValue(partner.valueKey, cell("tags", ownTag), "食品") },
      {
        id: otherTag,
        userId: partner.userId,
        groupId: parents.groupId,
        name: await groupValue(parents.key, cell("tags", otherTag), "食品"),
      },
    ])
    for (const tag of [ownTag, otherTag]) {
      const result = await call(partner, "add_items", { group_id: groupId, items: [{ name: "卵", tag_ids: [tag] }] })
      expect(codeOf(result)).toBe("invalid_input")
    }
    expect(await itemsIn(groupId)).toEqual([])
  })

  describe("使えないグループ", () => {
    // Scenario: オフにすると次の呼び出しから止まる
    it("オフ・許可待ち・抜けた人・入っていないグループには、どれも同じ応答で断り、何も書かず、お知らせも残さない", async () => {
      const waiting = await home()
      await db
        .update(schema.groupMembers)
        .set({ agentsAllowedAt: null })
        .where(groups.memberRow(waiting.groupId, waiting.owner))
      const off = await home()
      await setGroup(off.groupId, { agentsRequestedAt: null })
      const left = await home()
      await db.delete(schema.groupMembers).where(groups.memberRow(left.groupId, left.partner))
      const foreign = { ...(await home()), partner: await groups.member(ALL) }
      const answers: string[] = []
      for (const { owner, partner, groupId, key } of [waiting, off, left, foreign]) {
        const id = await groups.addItem(owner, key, "卵")
        const before = await snapshot([groupId], [owner, partner])
        for (const [tool, args] of [
          ["add_items", { items: [{ name: "牛乳" }] }],
          ["update_item", { id, quantity: 9 }],
          ["create_shopping_list", { name: "西友", item_ids: [id] }],
          ["delete_items", { items: [{ id, name: "卵" }] }],
        ] as const) {
          answers.push(JSON.stringify(await call(partner, tool, { group_id: groupId, ...args })))
        }
        expect(await snapshot([groupId], [owner, partner])).toBe(before)
        expect(await operationsOf(partner)).toEqual([])
        expect(await notices.of(partner.userId)).toEqual([])
      }
      expect(new Set(answers).size).toBe(1)
      expect(answers[0]).toContain("group_unavailable")
    })

    it("「グループの商品も」のないトークンでは、書く道具に group_id を渡しても断る", async () => {
      const me = await groups.member(["read", "write", "delete"])
      const { groupId } = await groups.usableGroup("わが家", me)
      const result = await call(me, "add_items", { group_id: groupId, items: [{ name: "卵" }] })
      expect(codeOf(result)).toBe("invalid_input")
      expect(await itemsIn(groupId)).toEqual([])
    })
  })

  describe("delete_items", () => {
    // Scenario: オーナーが削除を許したグループの商品だけ消せる
    it("「削除も許す」がオフの間は何も消えず、オンにすると消えて、メンバーの端末からもなくなる", async () => {
      const { owner, partner, groupId, key } = await home()
      const id = await groups.addItem(owner, key, "卵")
      const args = { group_id: groupId, items: [{ id, name: "卵" }] }
      expect(codeOf(await call(partner, "delete_items", args))).toBe("group_delete_off")
      expect(await liveIn(groupId)).toEqual([id])
      expect(await notices.of(partner.userId)).toEqual([])

      await allowDelete(groupId)
      expect((await call(partner, "delete_items", args)).structuredContent).toEqual({ items: [{ id, status: "done" }] })
      const { changes } = await pull.pull(owner.userId, undefined, SYNC_VERSION)
      expect(changes.items).toEqual([expect.objectContaining({ id, deletedAt: expect.anything() })])
    })

    it("オーナーが許していても、「削除」のないトークンでは消せない", async () => {
      const me = await groups.member(["read", "write", "groups"])
      const { groupId, key } = await groups.usableGroup("わが家", me)
      await allowDelete(groupId)
      const id = await groups.addItem(me, key, "卵")
      const response = await POST(
        mcpRequest(
          me.token,
          callTool("delete_items", { request_id: crypto.randomUUID(), group_id: groupId, items: [{ id, name: "卵" }] })
        )
      )
      expect((await response.json()).error).toEqual({ code: -32602, message: "Invalid params" })
      expect(await liveIn(groupId)).toEqual([id])
    })

    // Scenario: グループの進行中のリストにある商品は消せない
    it("ほかのメンバーの進行中のリストに入っている商品は消せない", async () => {
      const { owner, partner, groupId, key } = await home()
      await allowDelete(groupId)
      const id = await groups.addItem(partner, key, "卵")
      await addEntry(owner, key, (entry) => groupValue(key, cell("list_items", entry), "卵"))
      const result = await call(partner, "delete_items", { group_id: groupId, items: [{ id, name: "卵" }] })
      expect(result.structuredContent).toMatchObject({ error: { code: "in_active_list" }, in_active_list_ids: [id] })
      expect(await liveIn(groupId)).toEqual([id])
    })

    // Scenario: リストの名前を読めなければグループの商品を消さない
    it("進行中のリストに解けない名前の行があれば、何も消さない", async () => {
      const { owner, partner, groupId, key } = await home()
      await allowDelete(groupId)
      const id = await groups.addItem(partner, key, "卵")
      await addEntry(owner, key, () => groupValue(key, cell("list_items", crypto.randomUUID()), "卵"))
      const result = await call(partner, "delete_items", { group_id: groupId, items: [{ id, name: "卵" }] })
      expect(codeOf(result)).toBe("active_lists_unreadable")
      expect(await liveIn(groupId)).toEqual([id])
      expect(await notices.of(partner.userId)).toEqual([])
    })
  })

  describe("メンバーへのお知らせ", () => {
    // Scenario: グループの商品の操作は全員に届く
    it("追加・変更・削除は、今のメンバーの全員に、だれが何件したかとして届く。抜けた人と、ほかのグループの人には届かない", async () => {
      const [owner, partner, left, outsider] = await Promise.all([ALL, ALL, ALL, ALL].map(groups.member))
      const { groupId, key } = await groups.usableGroup("わが家", owner, partner, left)
      await db.delete(schema.groupMembers).where(groups.memberRow(groupId, left))
      await groups.usableGroup("実家", outsider, partner)
      await allowDelete(groupId)
      const id = await groups.addItem(owner, key, "卵")
      await call(partner, "add_items", { group_id: groupId, items: [{ name: "牛乳" }, { name: "豆乳" }] })
      await call(partner, "update_item", { group_id: groupId, id, quantity: 5 })
      await call(partner, "delete_items", { group_id: groupId, items: [{ id, name: "卵" }] })
      const by = (itemCount: number) => [{ userId: partner.userId, itemCount }]
      for (const { userId } of [owner, partner]) {
        const rows = await notices.of(userId)
        expect(rows.sort((a, b) => a.kind.localeCompare(b.kind))).toMatchObject([
          { kind: "group_agent_items_added", groupId, itemCount: 2, details: by(2) },
          { kind: "group_agent_items_deleted", groupId, itemCount: 1, details: by(1) },
          { kind: "group_agent_items_updated", groupId, itemCount: 1, details: by(1) },
        ])
      }
      for (const { userId } of [outsider, left]) expect(await notices.of(userId)).toEqual([])
    })

    // Scenario: 消した商品の名前はサーバーで読めない
    it("消した商品の名前は、グループの鍵の暗号文だけが残り、鍵のあるメンバーは開ける。追加と変更の名前は残らない", async () => {
      const { owner, partner, groupId, key } = await home()
      await allowDelete(groupId)
      const ids = [await groups.addItem(owner, key, "卵"), await groups.addItem(owner, key, "牛乳")]
      await call(partner, "add_items", { group_id: groupId, items: [{ name: "豆乳" }] })
      await call(partner, "update_item", { group_id: groupId, id: ids[0], name: "たまご" })
      await call(partner, "delete_items", {
        group_id: groupId,
        items: [{ id: ids[0], name: "たまご" }, { id: ids[1], name: "牛乳" }],
      })
      const rows = await notices.of(owner.userId)
      expect(JSON.stringify(rows)).not.toMatch(/卵|たまご|牛乳|豆乳|わが家/)
      const [activity] = parseAgentActivities(rows.find(({ kind }) => kind === "group_agent_items_deleted")!.details)!
      const [{ id, value, count }] = activity.deleted
      expect(count).toBe(2)
      expect(value).toMatch(new RegExp(`^e1\\.g${key.keyId}\\.`))
      expect(JSON.parse(await open(key, deletedNamesCell(id), value))).toEqual(["たまご", "牛乳"])
      for (const row of rows.filter(({ kind }) => kind !== "group_agent_items_deleted")) {
        expect(row.details).toEqual([{ userId: partner.userId, itemCount: 1, deleted: [] }])
      }
    })

    // Scenario: グループのリストの作成は持ち主だけに届く
    it("リストの作成は持ち主だけに届き、個人のリストの分と 1 行にまとまる", async () => {
      const { owner, partner, groupId, key } = await home()
      const id = await groups.addItem(owner, key, "卵")
      const own = await addPersonalItem(partner, "牛乳")
      await call(partner, "create_shopping_list", { group_id: groupId, name: "西友", item_ids: [id] })
      await call(partner, "create_shopping_list", { name: "自分用", item_ids: [own] })
      expect(await notices.of(partner.userId)).toMatchObject([
        { kind: "mcp_list_created", groupId: "", itemCount: 2, details: null },
      ])
      expect(await notices.of(owner.userId)).toEqual([])
    })

    it("済んだ要求を呼び直しても、件数は増えない", async () => {
      const { owner, partner, groupId } = await home()
      const args = { group_id: groupId, request_id: crypto.randomUUID(), items: [{ name: "卵" }] }
      await call(partner, "add_items", args)
      await call(partner, "add_items", args)
      expect(await notices.of(owner.userId)).toMatchObject([{ itemCount: 1, details: [{ itemCount: 1 }] }])
    })
  })

  // Scenario: 入れ替え待ちの間は読めるが書けない
  it("鍵の入れ替えを待つ間は、一覧は返り、追加と変更と削除は何も変えず、お知らせも残さない", async () => {
    const { owner, partner, groupId, key } = await home()
    await allowDelete(groupId)
    const id = await groups.addItem(owner, key, "卵")
    await setGroup(groupId, { rotationNeededAt: new Date() })
    const response = await POST(mcpRequest(partner.token, callTool("list_items", { group_id: groupId })))
    expect((await response.json()).result.structuredContent.items).toMatchObject([{ id, name: "卵" }])
    const before = await snapshot([groupId], [owner, partner])
    for (const [tool, args] of [
      ["add_items", { items: [{ name: "牛乳" }] }],
      ["update_item", { id, quantity: 9 }],
      ["create_shopping_list", { name: "西友", item_ids: [id] }],
      ["delete_items", { items: [{ id, name: "卵" }] }],
    ] as const) {
      const result = await call(partner, tool, { group_id: groupId, ...args })
      expect(result.structuredContent.error).toMatchObject({
        code: "group_key_changing",
        message: expect.stringContaining("アプリを開くと、書けるように"),
      })
    }
    expect(await snapshot([groupId], [owner, partner])).toBe(before)
    expect(await operationsOf(partner)).toEqual([])
    expect(await notices.of(partner.userId)).toEqual([])
  })

  describe("書く途中の変化", () => {
    /** 道具がグループを読んだ後、書く前のロックを待っている間に、change を確定させる */
    async function during<T extends Promise<ToolResult> | Promise<ToolResult>[]>(
      groupId: string,
      start: () => T,
      change: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<unknown>
    ): Promise<ToolResult[]> {
      let running: Promise<ToolResult[]> | undefined
      await db.transaction(async (tx) => {
        await tx.select({ id: schema.groups.id }).from(schema.groups).where(eq(schema.groups.id, groupId)).for("update")
        const started = [start()].flat() as Promise<ToolResult>[]
        running = Promise.all(started)
        running.catch(() => {})
        await waitUntilBlocked(started)
        await change(tx)
      })
      return running!
    }

    it("書く直前にオーナーがオフにするか、本人が抜けると、1 件も書かない", async () => {
      for (const kind of ["off", "left"] as const) {
        const { owner, partner, groupId } = await home()
        const args = { group_id: groupId, request_id: crypto.randomUUID(), items: [{ name: "卵" }, { name: "牛乳" }] }
        const [result] = await during(
          groupId,
          () => call(partner, "add_items", args),
          (tx) =>
            kind === "off"
              ? tx.update(schema.groups).set({ agentsRequestedAt: null }).where(eq(schema.groups.id, groupId))
              : tx.delete(schema.groupMembers).where(groups.memberRow(groupId, partner))
        )
        expect(codeOf(result)).toBe("group_unavailable")
        expect(await itemsIn(groupId)).toEqual([])
        // 書かなかったことは、だれにも知らせない
        for (const { userId } of [owner, partner]) expect(await notices.of(userId)).toEqual([])
        expect(await operationsOf(partner)).toEqual([])
      }
    })

    it("消す直前に鍵が替わると、前の鍵で包んだ名前を残さず、消さない。呼び直すと、新しい鍵の名前を残して消す", async () => {
      const { owner, partner, groupId, key } = await home()
      await allowDelete(groupId)
      const id = await groups.addItem(partner, key, "卵")
      const next = generateGroupKey(groupId, 2)
      await groups.putKey(next, key, [owner, partner])
      await setGroup(groupId, { currentKeyId: key.keyId })
      const args = { group_id: groupId, request_id: crypto.randomUUID(), items: [{ id, name: "卵" }] }
      const [result] = await during(
        groupId,
        () => call(partner, "delete_items", args),
        (tx) => tx.update(schema.groups).set({ currentKeyId: next.keyId }).where(eq(schema.groups.id, groupId))
      )
      expect(codeOf(result)).toBe("group_key_changing")
      expect(await liveIn(groupId)).toEqual([id])
      expect(await notices.of(owner.userId)).toEqual([])
      expect((await call(partner, "delete_items", args)).isError).toBeFalsy()
      expect(JSON.stringify(await notices.of(owner.userId))).toContain(`e1.g${next.keyId}.`)
    })

    it("消す直前にオーナーが「削除も許す」をオフにすると、消さない", async () => {
      const { partner, groupId, key } = await home()
      await allowDelete(groupId)
      const id = await groups.addItem(partner, key, "卵")
      const [result] = await during(
        groupId,
        () => call(partner, "delete_items", { group_id: groupId, items: [{ id, name: "卵" }] }),
        (tx) => tx.update(schema.groups).set({ agentsDeleteAllowedAt: null }).where(eq(schema.groups.id, groupId))
      )
      expect(codeOf(result)).toBe("group_delete_off")
      expect(await liveIn(groupId)).toEqual([id])
    })

    it("書く直前にトークンを取り消すか、期限が切れるか、「削除」の許しがなくなると、消さない", async () => {
      for (const change of ["revoked", "expired", "noDelete"] as const) {
        const { partner, groupId, key } = await home()
        await allowDelete(groupId)
        const id = await groups.addItem(partner, key, "卵")
        const own = eq(schema.mcpTokens.userId, partner.userId)
        const [result] = await during(
          groupId,
          () => call(partner, "delete_items", { group_id: groupId, items: [{ id, name: "卵" }] }),
          (tx) =>
            change === "revoked"
              ? tx.delete(schema.mcpTokens).where(own)
              : tx
                  .update(schema.mcpTokens)
                  .set(change === "expired" ? { expiresAt: new Date(Date.now() - 1000) } : { scopes: ["read", "write", "groups"] })
                  .where(own)
        )
        expect(codeOf(result)).toBe("group_unavailable")
        expect(await liveIn(groupId)).toEqual([id])
      }
    })

    it("書く直前に鍵の入れ替え待ちになると、消すのも含めて、何も変えない", async () => {
      const { partner, groupId, key } = await home()
      await allowDelete(groupId)
      const id = await groups.addItem(partner, key, "卵")
      for (const [tool, args] of [
        ["add_items", { items: [{ name: "牛乳" }] }],
        ["delete_items", { items: [{ id, name: "卵" }] }],
      ] as const) {
        await setGroup(groupId, { rotationNeededAt: null })
        const [result] = await during(
          groupId,
          () => call(partner, tool, { group_id: groupId, ...args }),
          (tx) => tx.update(schema.groups).set({ rotationNeededAt: new Date() }).where(eq(schema.groups.id, groupId))
        )
        expect(codeOf(result)).toBe("group_key_changing")
      }
      expect(await liveIn(groupId)).toEqual([id])
    })

    /** 次の鍵を配り終えて、今の鍵はまだ前のままのグループ */
    async function homeBeforeKeyChange() {
      const { key, ...rest } = await home()
      const next = generateGroupKey(rest.groupId, 2)
      await groups.putKey(next, key, [rest.owner, rest.partner])
      await setGroup(rest.groupId, { currentKeyId: key.keyId })
      return { ...rest, next }
    }

    it("足す直前に鍵が替わると、お知らせも操作の記録も残さずに断る。呼び直すと、新しい鍵で書いて 1 回だけ知らせる", async () => {
      const { owner, partner, groupId, next } = await homeBeforeKeyChange()
      const args = { group_id: groupId, request_id: crypto.randomUUID(), items: [{ name: "卵" }] }
      const [result] = await during(
        groupId,
        () => call(partner, "add_items", args),
        (tx) => tx.update(schema.groups).set({ currentKeyId: next.keyId }).where(eq(schema.groups.id, groupId))
      )
      expect(codeOf(result)).toBe("group_key_changing")
      expect(await itemsIn(groupId)).toEqual([])
      expect(await operationsOf(partner)).toEqual([])
      for (const { userId } of [owner, partner]) expect(await notices.of(userId)).toEqual([])

      expect((await call(partner, "add_items", args)).isError).toBeFalsy()
      const [item] = await itemsIn(groupId)
      expect(await open(next, cell("items", item.id), item.name)).toBe("卵")
      expect(await notices.of(owner.userId)).toMatchObject([{ kind: "group_agent_items_added", itemCount: 1 }])
    })

    it("お知らせを残した後に鍵が替わると、前の鍵の値では書かず、呼び直しても書かない。新しい request_id なら新しい鍵で書く", async () => {
      const { partner, groupId, next } = await homeBeforeKeyChange()
      const original = sync.push.bind(sync)
      vi.spyOn(sync, "push").mockImplementationOnce(async (...input) => {
        await setGroup(groupId, { currentKeyId: next.keyId })
        return original(...input)
      })
      const args = { group_id: groupId, items: [{ name: "卵" }] }
      const request_id = crypto.randomUUID()
      const result = await call(partner, "add_items", { ...args, request_id })
      expect(codeOf(result)).toBe("group_key_changing")
      expect(await call(partner, "add_items", { ...args, request_id })).toEqual(result)
      expect(await itemsIn(groupId)).toEqual([])
      expect((await call(partner, "add_items", args)).isError).toBeFalsy()
      const [item] = await itemsIn(groupId)
      expect(await open(next, cell("items", item.id), item.name)).toBe("卵")
    })

    // Scenario: 途中で鍵が替わっても二重にならない
    it("3 件のうち 1 件を書いた所で入れ替え待ちになると、書けたものと書けなかったものを分けて返し、増えない", async () => {
      const { partner, groupId } = await home()
      const original = sync.push.bind(sync)
      vi.spyOn(sync, "push").mockImplementationOnce(async (userId, operations, version, guard) => {
        const first = await original(userId, operations.slice(0, 1), version, guard)
        await setGroup(groupId, { rotationNeededAt: new Date() })
        const rest = await original(userId, operations.slice(1), version, guard)
        return { ...rest, results: [...first.results, ...rest.results] }
      })
      const args = {
        group_id: groupId,
        request_id: crypto.randomUUID(),
        items: [{ name: "卵" }, { name: "牛乳" }, { name: "豆乳" }],
      }
      const result = await call(partner, "add_items", args)
      const [item, ...more] = await itemsIn(groupId)
      expect(more).toEqual([])
      const failed = { id: expect.any(String), status: "failed", reason: "group_key_changing" }
      expect(result.structuredContent).toEqual({
        error: { code: "rejected", message: expect.stringContaining("書けなかったものだけを、新しい request_id") },
        items: [{ id: item.id, status: "done" }, failed, failed],
      })
      await setGroup(groupId, { rotationNeededAt: null })
      expect(await call(partner, "add_items", args)).toEqual(result)
      expect(await itemsIn(groupId)).toHaveLength(1)
    })

    it("同じ要求が同時に 2 つ来ても、1 組だけで、同じ ID が返る", async () => {
      const { partner, groupId } = await home()
      const args = { group_id: groupId, request_id: crypto.randomUUID(), items: [{ name: "卵" }, { name: "牛乳" }] }
      const [first, second] = await during(
        groupId,
        () => [call(partner, "add_items", args), call(partner, "add_items", args)],
        async () => {}
      )
      expect(first.isError).toBeFalsy()
      expect(second).toEqual(first)
      expect(await itemsIn(groupId)).toHaveLength(2)
    })
  })
})
