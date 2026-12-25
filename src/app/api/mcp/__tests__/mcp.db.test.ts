// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { encryptValue, type ValueKey } from "@/modules/e2ee/domain/crypto"
import type { E2eeCell } from "@/modules/e2ee/domain/encryptedColumns"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import { createE2eeFixture } from "@/test/e2eeDb"
import { callTool, mcpRequest, prepareMcpToken } from "@/test/mcpToken"

/**
 * `/api/mcp` の入口から DB まで（#304 の 1.5・1.6）を、本物の route で確かめる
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

const DAY = 24 * 60 * 60 * 1000
const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }

interface ListedItem {
  id: string
  name: string
  tags: { id: string; name: string | null }[]
  purchased: boolean
  in_active_list: boolean
}

describe.skipIf(!TEST_DB_URL)("/api/mcp（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let drizzle: typeof import("drizzle-orm")
  let POST: typeof import("../route").POST
  let fixture: ReturnType<typeof createE2eeFixture>

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    vi.stubEnv("VERCEL_ENV", "")
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    drizzle = await import("drizzle-orm")
    POST = (await import("../route")).POST
    fixture = createE2eeFixture(db)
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
  })

  /** 移行の済んだ人と、使えるトークン */
  async function connected(values: Partial<typeof schema.mcpTokens.$inferInsert> = {}) {
    const userId = await fixture.user("migrated")
    const prepared = await prepareMcpToken(userId)
    await db.insert(schema.mcpTokens).values({
      id: prepared.id,
      userId,
      name: "Muse",
      proofHash: prepared.proofHash,
      wrappedDataKey: prepared.wrappedDataKey,
      keyGeneration: 1,
      scopes: ["read"],
      environment: "local",
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + DAY),
      ...values,
    })
    return { ...prepared, userId }
  }

  const seal = (key: ValueKey, table: E2eeCell["table"], rowId: string, value: string) =>
    encryptValue(key, { table, column: "name", rowId } as E2eeCell, value)

  async function addItem(
    { userId, valueKey }: { userId: string; valueKey: ValueKey },
    name: string,
    values: Partial<typeof schema.items.$inferInsert> = {}
  ) {
    const id = crypto.randomUUID()
    await db.insert(schema.items).values({ id, userId, name: await seal(valueKey, "items", id, name), ...values })
    return id
  }

  async function list(token: string, args: Record<string, unknown> = {}) {
    const response = await POST(mcpRequest(token, callTool("list_items", args)))
    expect(response.status).toBe(200)
    const { result } = await response.json()
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent)
    return result as {
      isError?: boolean
      structuredContent: {
        items: ListedItem[]
        unreadable_count: number
        next_cursor: string | null
        error?: { code: string }
      }
    }
  }
  const namesOf = async (token: string, args?: Record<string, unknown>) =>
    (await list(token, args)).structuredContent.items.map(({ name }) => name)

  it("グループの商品・他人の商品・消した商品は一覧に出ない", async () => {
    const [me, other] = [await connected(), await connected()]
    const group = await fixture.group(me.userId, other.userId)
    await addItem(me, "卵")
    await addItem(me, "牛乳", { groupId: group })
    await addItem(me, "消した商品", { deletedAt: new Date() })
    await addItem({ ...me, userId: other.userId }, "他人の商品")
    const { structuredContent } = await list(me.token, { include_purchased: true })
    expect(structuredContent.items.map(({ name }) => name)).toEqual(["卵"])
    // 範囲の外の行は、読めない数にも入らない
    expect(structuredContent.unreadable_count).toBe(0)
  })

  it("購入済みの商品は、求められたときだけ返る", async () => {
    const me = await connected()
    await addItem(me, "買った", { purchasedAt: new Date(), createdAt: new Date("2026-01-01T00:00:00Z") })
    await addItem(me, "まだ", { createdAt: new Date("2026-01-02T00:00:00Z") })
    expect(await namesOf(me.token)).toEqual(["まだ"])
    expect(await namesOf(me.token, { include_purchased: true })).toEqual(["まだ", "買った"])
  })

  it("続きをカーソルで取れる（同じ時刻・マイクロ秒だけ違う行でも、重なりと抜けがない）", async () => {
    const me = await connected()
    const ids = Array.from({ length: 120 }, () => crypto.randomUUID())
    const rows = await Promise.all(
      ids.map(async (id, i) => ({ id, userId: me.userId, name: await seal(me.valueKey, "items", id, `商品${i}`) }))
    )
    await db.insert(schema.items).values(rows)
    // 40 件ずつ、同じ時刻と 1 マイクロ秒違いにする
    for (const [i, start] of [0, 40, 80].entries()) {
      await db
        .update(schema.items)
        .set({ createdAt: drizzle.sql`timestamp '2026-12-25 01:02:03.123456' + ${i}::int * interval '1 microsecond'` })
        .where(drizzle.inArray(schema.items.id, ids.slice(start, start + 40)))
    }
    const first = (await list(me.token, { limit: 100 })).structuredContent
    expect(first.items).toHaveLength(100)
    const second = (await list(me.token, { limit: 100, cursor: first.next_cursor })).structuredContent
    expect(second.items).toHaveLength(20)
    expect(second.next_cursor).toBeNull()
    expect([...first.items, ...second.items].map(({ id }) => id).sort()).toEqual([...ids].sort())
  })

  it("1970 年より前と 2286 年より後の日時の商品も、カーソルで重なりと抜けなしに取れる", async () => {
    const me = await connected()
    // 近い日時を並べ、位置が丸まると重なるか抜けるようにする
    const dates = [
      "9999-12-31 23:59:59.999002",
      "9999-12-31 23:59:59.999001",
      "9999-12-31 23:59:59.999",
      "2286-11-20 17:46:40.000001",
      "1969-12-31 23:59:59.999999",
      "0001-01-01 00:00:00.000002",
      "0001-01-01 00:00:00.000001",
      "0001-01-01 00:00:00",
    ]
    for (const [i, date] of dates.entries()) {
      const id = await addItem(me, `商品${i}`)
      await db
        .update(schema.items)
        .set({ createdAt: drizzle.sql`${date}::text::timestamp` })
        .where(drizzle.eq(schema.items.id, id))
    }
    const names: string[] = []
    let cursor: string | null = null
    for (let calls = 0; calls < dates.length; calls++) {
      const { structuredContent } = await list(me.token, { limit: 1, ...(cursor && { cursor }) })
      names.push(...structuredContent.items.map(({ name }) => name))
      cursor = structuredContent.next_cursor
    }
    expect(names).toEqual(dates.map((_, i) => `商品${i}`))
    expect(cursor).toBeNull()
  })

  it("個人のタグと、個人の進行中のリストにあることを付ける", async () => {
    const me = await connected()
    const group = await fixture.group(me.userId)
    const [milk, egg] = [await addItem(me, "牛乳"), await addItem(me, "卵")]
    const [tag, groupTag] = [crypto.randomUUID(), crypto.randomUUID()]
    await db.insert(schema.tags).values([
      { id: tag, userId: me.userId, name: await seal(me.valueKey, "tags", tag, "食品") },
      { id: groupTag, userId: me.userId, groupId: group, name: "家族のタグ" },
    ])
    await db.insert(schema.itemTags).values([
      { itemId: milk, tagId: tag },
      { itemId: milk, tagId: groupTag },
    ])
    const addToList = async (name: string, values: Partial<typeof schema.shoppingLists.$inferInsert>) => {
      const [listId, entry] = [crypto.randomUUID(), crypto.randomUUID()]
      await db
        .insert(schema.shoppingLists)
        .values({ id: listId, userId: me.userId, name: await seal(me.valueKey, "shopping_lists", listId, "リスト"), ...values })
      await db
        .insert(schema.listItems)
        .values({ id: entry, listId, userId: me.userId, name: await seal(me.valueKey, "list_items", entry, name) })
    }
    await addToList("牛乳", {})
    await addToList("卵", { status: "completed" })
    await addToList("卵", { groupId: group })
    await addToList("卵", { deletedAt: new Date() })
    const { items } = (await list(me.token)).structuredContent
    expect(new Map(items.map((item) => [item.id, [item.tags, item.in_active_list]]))).toEqual(
      new Map<string, unknown>([
        [milk, [[{ id: tag, name: "食品" }], true]],
        [egg, [[], false]],
      ])
    )
  })

  it("平文が混じっている間は道具を断る", async () => {
    const me = await connected()
    await addItem(me, "卵")
    await db.update(schema.e2eeKeySets).set({ migratedAt: null }).where(drizzle.eq(schema.e2eeKeySets.userId, me.userId))
    const result = await list(me.token)
    expect(result.isError).toBe(true)
    expect(result.structuredContent.error?.code).toBe("migration_incomplete")
    expect(JSON.stringify(result)).not.toContain("卵")
  })

  it("読めない商品は数だけ返す（列の暗号化が壊れた行も、一覧の全体を落とさない）", async () => {
    const me = await connected()
    await addItem(me, "卵")
    const broken = await addItem(me, "壊れた商品")
    await db.execute(drizzle.sql`UPDATE items SET name = 's1.broken' WHERE id = ${broken}`)
    const { structuredContent } = await list(me.token)
    expect(structuredContent.items.map(({ name }) => name)).toEqual(["卵"])
    expect(structuredContent.unreadable_count).toBe(1)
    expect(JSON.stringify(structuredContent)).not.toContain("s1.")
  })

  it("取り消し・期限切れ・ほかの環境・鍵の作り直しの後のトークンは、でたらめなトークンと同じ 401 になる", async () => {
    const answers: string[] = []
    const collect = async (token: string) => {
      const response = await POST(mcpRequest(token, LIST))
      answers.push(JSON.stringify([response.status, [...response.headers], await response.text()]))
    }
    const revoked = await connected()
    expect((await POST(mcpRequest(revoked.token, LIST))).status).toBe(200)
    await db.delete(schema.mcpTokens).where(drizzle.eq(schema.mcpTokens.id, revoked.id))
    await collect(revoked.token)
    await collect((await connected({ expiresAt: new Date(Date.now() - 1000) })).token)
    await collect((await connected({ environment: "production" })).token)
    const reset = await connected()
    await db.update(schema.e2eeKeySets).set({ generation: 2 }).where(drizzle.eq(schema.e2eeKeySets.userId, reset.userId))
    await collect(reset.token)
    await collect((await prepareMcpToken(reset.userId)).token)
    await collect("random")
    expect(new Set(answers).size).toBe(1)
    expect(answers[0]).toMatch(/^\[401,/)
  })

  it("保存したものだけでは包みを開けない（行の値のどれも、トークンの代わりにならない）", async () => {
    const me = await connected()
    const [row] = await db.select().from(schema.mcpTokens).where(drizzle.eq(schema.mcpTokens.id, me.id))
    expect((await POST(mcpRequest(`smm1.${me.id}.${row.proofHash}`, LIST))).status).toBe(401)
    for (const secret of me.secrets) expect(JSON.stringify(row)).not.toContain(secret)
  })

  it("最後に使った日時を書き、5 分の間は書き直さない", async () => {
    const me = await connected()
    const lastUsed = async () =>
      (await db.select({ at: schema.mcpTokens.lastUsedAt }).from(schema.mcpTokens).where(drizzle.eq(schema.mcpTokens.id, me.id)))[0].at
    await POST(mcpRequest(me.token, LIST))
    const first = await lastUsed()
    expect(first).not.toBeNull()
    await POST(mcpRequest(me.token, LIST))
    expect(await lastUsed()).toEqual(first)
    await db
      .update(schema.mcpTokens)
      .set({ lastUsedAt: new Date(first!.getTime() - 6 * 60_000) })
      .where(drizzle.eq(schema.mcpTokens.id, me.id))
    await POST(mcpRequest(me.token, LIST))
    expect((await lastUsed())!.getTime()).toBeGreaterThanOrEqual(first!.getTime())
  })

  it("トークンの上限（1 分 60 回）を超えた要求は 429 で断る", async () => {
    // 数えている間に窓が明けないように、時計を止める
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() })
    try {
      const me = await connected()
      for (let i = 0; i < 60; i++) expect((await POST(mcpRequest(me.token, LIST))).status).toBe(200)
      const response = await POST(mcpRequest(me.token, callTool("list_items")))
      expect(response.status).toBe(429)
      expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("止めている間は 404 になる", async () => {
    const me = await connected()
    vi.stubEnv("MCP_SERVER", "off")
    expect((await POST(mcpRequest(me.token, LIST))).status).toBe(404)
  })
})
