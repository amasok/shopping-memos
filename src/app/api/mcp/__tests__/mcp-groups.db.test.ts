// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import {
  encryptValue,
  generateGroupKey,
  wrapForSelf,
  wrapPreviousKey,
  type GroupKey,
  type ValueKey,
} from "@/modules/e2ee/domain/crypto"
import type { E2eeCell } from "@/modules/e2ee/domain/encryptedColumns"
import { createE2eeFixture } from "@/test/e2eeDb"
import { groupValue } from "@/test/groupKeyDevice"
import { callTool, mcpRequest, prepareMcpToken } from "@/test/mcpToken"

/**
 * グループの商品を見る道具（#428 の段階 2）を、本物の route で、入口から DB まで確かめる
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

interface Member {
  userId: string
  valueKey: ValueKey
  token: string
}

describe.skipIf(!TEST_DB_URL)("/api/mcp のグループ（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let drizzle: typeof import("drizzle-orm")
  let POST: typeof import("../route").POST
  let fixture: ReturnType<typeof createE2eeFixture>
  const groupIds: string[] = []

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
    if (groupIds.length > 0) {
      await db.delete(schema.e2eeGroupKeys).where(drizzle.inArray(schema.e2eeGroupKeys.groupId, groupIds))
    }
    await fixture?.cleanup()
  })

  /** 移行の済んだ人と、使えるトークン */
  async function member(scopes = ["read", "groups"]): Promise<Member> {
    const userId = await fixture.user("migrated")
    const { id, proofHash, wrappedDataKey, valueKey, token } = await prepareMcpToken(userId)
    await db.insert(schema.mcpTokens).values({
      id,
      userId,
      name: "Muse",
      proofHash,
      wrappedDataKey,
      keyGeneration: 1,
      scopes,
      environment: "local",
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    })
    return { userId, valueKey, token }
  }

  const cell = (table: E2eeCell["table"], rowId: string, column = "name") => ({ table, column, rowId }) as E2eeCell

  /** 鍵を置く。holders は自分の鍵で包んだ人、received は公開鍵で包まれて届いただけの人 */
  async function putKey(key: GroupKey, previous: GroupKey | null, holders: Member[], received: Member[] = []) {
    await db.insert(schema.e2eeGroupKeys).values({
      id: key.keyId,
      groupId: key.groupId,
      version: key.version,
      previousWrapped: previous && (await wrapPreviousKey(key, previous)),
      accessHash: "x",
    })
    for (const { userId, valueKey } of holders) {
      const selfWrapped = await wrapForSelf(valueKey.key, userId, key)
      await db.insert(schema.e2eeGroupKeyWraps).values({ keyId: key.keyId, userId, selfWrapped, memberProof: "x" })
    }
    for (const { userId } of received) {
      await db.insert(schema.e2eeGroupKeyWraps).values({ keyId: key.keyId, userId, sealed: "g1.x", memberProof: "x" })
    }
    await db.update(schema.groups).set({ currentKeyId: key.keyId }).where(drizzle.eq(schema.groups.id, key.groupId))
  }

  /** 全員が許可した、使えるグループ。1 人目がオーナー */
  async function usableGroup(name: string, ...members: Member[]) {
    const groupId = await fixture.group(...members.map(({ userId }) => userId))
    groupIds.push(groupId)
    const key = generateGroupKey(groupId, 1)
    const now = new Date()
    await db
      .update(schema.groups)
      .set({
        name: await groupValue(key, cell("groups", groupId), name),
        encryptionStartedAt: now,
        migratedAt: now,
        agentsRequestedAt: now,
      })
      .where(drizzle.eq(schema.groups.id, groupId))
    await db.update(schema.groupMembers).set({ agentsAllowedAt: now }).where(drizzle.eq(schema.groupMembers.groupId, groupId))
    await putKey(key, null, members)
    return { groupId, key }
  }

  async function addItem(author: Member, key: GroupKey, name: string, values: Partial<typeof schema.items.$inferInsert> = {}) {
    const id = crypto.randomUUID()
    await db.insert(schema.items).values({
      id,
      userId: author.userId,
      groupId: key.groupId,
      name: await groupValue(key, cell("items", id), name),
      ...values,
    })
    return id
  }
  async function addPersonalItem({ userId, valueKey }: Member, name: string) {
    const id = crypto.randomUUID()
    await db.insert(schema.items).values({ id, userId, name: await encryptValue(valueKey, cell("items", id), name) })
  }

  async function call({ token }: Member, tool: string, args: Record<string, unknown> = {}) {
    const response = await POST(mcpRequest(token, callTool(tool, args)))
    expect(response.status).toBe(200)
    return (await response.json()).result as {
      isError?: boolean
      structuredContent: {
        items: { id: string; name: string; tags: { name: string | null }[]; in_active_list: boolean; memo?: string }[]
        unreadable_count: number
        next_cursor: string | null
        error?: { code: string }
      }
    }
  }
  const namesOf = async (by: Member, args: Record<string, unknown> = {}) =>
    (await call(by, "list_items", args)).structuredContent.items.map(({ name }) => name).sort()
  const codeOf = async (by: Member, args: Record<string, unknown>) =>
    (await call(by, "list_items", args)).structuredContent.error?.code

  // Scenario: 省けば個人の商品だけが返る
  // Scenario: 選んだグループの商品だけが返る
  it("省けば個人の商品だけ、選べばほかのメンバーが書いたものも含めて、そのグループの商品だけが返る", async () => {
    const [me, partner] = [await member(), await member()]
    const [home, parents] = [await usableGroup("わが家", me, partner), await usableGroup("実家", partner, me)]
    await addPersonalItem(me, "卵")
    await addPersonalItem(partner, "他人の商品")
    await addItem(me, home.key, "牛乳")
    await addItem(partner, home.key, "パン")
    await addItem(me, home.key, "消した商品", { deletedAt: new Date() })
    await addItem(partner, parents.key, "米")
    expect(await namesOf(me)).toEqual(["卵"])
    expect(await namesOf(me, { group_id: home.groupId })).toEqual(["パン", "牛乳"].sort())
    expect(await namesOf(me, { group_id: parents.groupId })).toEqual(["米"])
    const { structuredContent } = await call(me, "list_items", { group_id: home.groupId })
    expect(structuredContent.unreadable_count).toBe(0)
  })

  it("別の範囲のカーソルを渡しても、選んだグループの外の商品は返らない", async () => {
    const me = await member()
    const { groupId, key } = await usableGroup("わが家", me)
    await addItem(me, key, "牛乳", { createdAt: new Date("2026-01-01T00:00:00Z") })
    await addPersonalItem(me, "卵")
    await addPersonalItem(me, "豆腐")
    const { next_cursor: cursor } = (await call(me, "list_items", { limit: 1 })).structuredContent
    expect(cursor).not.toBeNull()
    expect(await namesOf(me, { group_id: groupId, cursor })).toEqual(["牛乳"])
  })

  it("メモ・タグ・進行中のリストも、同じグループのものだけを付ける", async () => {
    const me = await member()
    const { groupId, key } = await usableGroup("わが家", me)
    const itemId = await addItem(me, key, "牛乳")
    await db
      .update(schema.items)
      .set({ memo: await groupValue(key, cell("items", itemId, "memo"), "低脂肪") })
      .where(drizzle.eq(schema.items.id, itemId))
    const [tag, ownTag] = [crypto.randomUUID(), crypto.randomUUID()]
    await db.insert(schema.tags).values([
      { id: tag, userId: me.userId, groupId, name: await groupValue(key, cell("tags", tag), "食品") },
      { id: ownTag, userId: me.userId, name: await encryptValue(me.valueKey, cell("tags", ownTag), "個人のタグ") },
    ])
    await db.insert(schema.itemTags).values([
      { itemId, tagId: tag },
      { itemId, tagId: ownTag },
    ])
    const addList = async (scope: string | null) => {
      const [listId, entry] = [crypto.randomUUID(), crypto.randomUUID()]
      const seal = (at: E2eeCell, value: string) => (scope ? groupValue(key, at, value) : encryptValue(me.valueKey, at, value))
      const name = await seal(cell("shopping_lists", listId), "リスト")
      await db.insert(schema.shoppingLists).values({ id: listId, userId: me.userId, groupId: scope, name })
      await db
        .insert(schema.listItems)
        .values({ id: entry, listId, userId: me.userId, groupId: scope, name: await seal(cell("list_items", entry), "牛乳") })
    }
    const item = async () =>
      (await call(me, "list_items", { group_id: groupId, include_memo: true })).structuredContent.items[0]
    await addList(null)
    expect(await item()).toMatchObject({ memo: "低脂肪", tags: [{ name: "食品" }], in_active_list: false })
    await addList(groupId)
    expect(await item()).toMatchObject({ in_active_list: true })
  })

  // Scenario: 使えないグループは理由を分けずに断る
  it("オフ・許可待ち・切り替え前・入っていない・ないグループは、どれも同じ応答で断る", async () => {
    const [me, other] = [await member(), await member()]
    const sharedGroup = async () => {
      const { groupId, key } = await usableGroup("わが家", me, other)
      await addItem(me, key, "ひみつの商品")
      return groupId
    }
    const broken = async (change: Partial<typeof schema.groups.$inferInsert>) => {
      const groupId = await sharedGroup()
      await db.update(schema.groups).set(change).where(drizzle.eq(schema.groups.id, groupId))
      return groupId
    }
    const waiting = await sharedGroup()
    await db
      .update(schema.groupMembers)
      .set({ agentsAllowedAt: null })
      .where(drizzle.and(drizzle.eq(schema.groupMembers.groupId, waiting), drizzle.eq(schema.groupMembers.userId, other.userId)))
    const foreign = await usableGroup("よその家", other)
    await addItem(other, foreign.key, "ひみつの商品")
    const answers: string[] = []
    for (const group_id of [
      waiting,
      await broken({ agentsRequestedAt: null }),
      await broken({ migratedAt: null }),
      foreign.groupId,
      crypto.randomUUID(),
    ]) {
      answers.push(JSON.stringify(await call(me, "list_items", { group_id })))
    }
    expect(new Set(answers).size).toBe(1)
    expect(answers[0]).toContain("group_unavailable")
  })

  it("抜けた人のトークンでは、鍵の包みが残っていても断る", async () => {
    const [owner, left] = [await member(), await member()]
    const { groupId, key } = await usableGroup("わが家", owner, left)
    await addItem(owner, key, "牛乳")
    expect(await namesOf(left, { group_id: groupId })).toEqual(["牛乳"])
    await db
      .delete(schema.groupMembers)
      .where(drizzle.and(drizzle.eq(schema.groupMembers.groupId, groupId), drizzle.eq(schema.groupMembers.userId, left.userId)))
    expect(await codeOf(left, { group_id: groupId })).toBe("group_unavailable")
    expect((await call(left, "list_groups")).structuredContent).toEqual({
      groups: [],
      unavailable: { group_unavailable: 0, group_key_waiting: 0 },
    })
    expect(await namesOf(owner, { group_id: groupId })).toEqual(["牛乳"])
  })

  // Scenario: オフにすると次の呼び出しから止まる
  it("オーナーがオフにすると、別のメンバーのエージェントも次の呼び出しから止まる", async () => {
    const [owner, partner] = [await member(), await member()]
    const { groupId, key } = await usableGroup("わが家", owner, partner)
    await addItem(owner, key, "牛乳")
    expect(await namesOf(partner, { group_id: groupId })).toEqual(["牛乳"])
    await db.update(schema.groups).set({ agentsRequestedAt: null }).where(drizzle.eq(schema.groups.id, groupId))
    const result = await call(partner, "list_items", { group_id: groupId })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).not.toContain("牛乳")
    expect(JSON.stringify(await call(partner, "list_groups"))).not.toMatch(new RegExp(`${groupId}|わが家`))
  })

  // Scenario: 使えるグループだけが並ぶ
  it("list_groups は、使えるグループの名前と、使えないグループの数だけを返す", async () => {
    const [me, other] = [await member(), await member()]
    const home = await usableGroup("わが家", me)
    const parents = await usableGroup("実家", other, me)
    await db
      .update(schema.groupMembers)
      .set({ agentsAllowedAt: null })
      .where(drizzle.and(drizzle.eq(schema.groupMembers.groupId, parents.groupId), drizzle.eq(schema.groupMembers.userId, me.userId)))
    await usableGroup("よその家", other)
    const { structuredContent } = await call(me, "list_groups")
    expect(structuredContent).toEqual({
      groups: [{ id: home.groupId, name: "わが家" }],
      unavailable: { group_unavailable: 1, group_key_waiting: 0 },
    })
  })

  // Scenario: 前の鍵で書かれた商品も読める
  // Scenario: 届いただけの鍵は開かない
  it("鍵が替わった後も前の商品を読めるが、新しい鍵が届いただけの人には返さず、アプリを開くよう案内する", async () => {
    const [owner, partner] = [await member(), await member()]
    const { groupId, key } = await usableGroup("わが家", owner, partner)
    await addItem(partner, key, "前の商品")
    // 入れ替えを待つ間も読める
    await db.update(schema.groups).set({ rotationNeededAt: new Date() }).where(drizzle.eq(schema.groups.id, groupId))
    expect(await namesOf(owner, { group_id: groupId })).toEqual(["前の商品"])
    const next = generateGroupKey(groupId, 2)
    await putKey(next, key, [owner], [partner])
    await addItem(owner, next, "後の商品")
    expect(await namesOf(owner, { group_id: groupId })).toEqual(["前の商品", "後の商品"].sort())

    const waiting = await call(partner, "list_items", { group_id: groupId })
    expect(waiting.structuredContent).toEqual({
      error: { code: "group_key_waiting", message: expect.stringContaining("アプリを開いて") },
    })
    expect((await call(partner, "list_groups")).structuredContent).toEqual({
      groups: [],
      unavailable: { group_unavailable: 0, group_key_waiting: 1 },
    })
  })

  // Scenario: 今あるトークンではグループを使えない
  it("「グループの商品も」のないトークンでは、使えるグループを選んでも断る", async () => {
    const me = await member(["read", "write", "delete"])
    const { groupId, key } = await usableGroup("わが家", me)
    await addItem(me, key, "牛乳")
    expect(await codeOf(me, { group_id: groupId })).toBe("invalid_input")
    expect(await namesOf(me)).toEqual([])
  })

  it("個人のデータに平文が混じっている間は、グループを選んでも断る", async () => {
    const me = await member()
    const { groupId, key } = await usableGroup("わが家", me)
    await addItem(me, key, "牛乳")
    await db.update(schema.e2eeKeySets).set({ migratedAt: null }).where(drizzle.eq(schema.e2eeKeySets.userId, me.userId))
    expect(await codeOf(me, { group_id: groupId })).toBe("migration_incomplete")
    expect((await call(me, "list_groups")).structuredContent.error?.code).toBe("migration_incomplete")
  })
})
